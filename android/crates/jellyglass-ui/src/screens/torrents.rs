//! qBittorrent on the server: the list, one torrent, adding, speed limits. Not to be confused with
//! `downloads`, which are the app's own files on the phone.

use super::requests::{set_up, trouble_with};
use crate::{scroll::Axis, theme::*, widgets::*, words::time_left, Cx, Keyboard};
use chrono::{DateTime, Local};
use egui::{pos2, vec2, Color32, Id, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{
    arr::format::bytes,
    qbit::{is_link, Action, Direction, Filter, Limit, QueueMove, Sort, Torrent, TorrentState, TrackerStatus},
    ErrorKind, Load, Msg, Overlay, State,
};

#[derive(Default)]
pub struct Torrents {
    filter: Filter,
    sort: Sort,
    reversed: bool,
    /// The row with the orders is open.
    sorting: bool,
    link: String,
    /// Empty: none.
    category: String,
    wait: bool,
    /// The limit being typed: whose, and the text.
    limit: Option<(Id, String)>,
}

const DOWN: &str = "\u{2193}";
const UP: &str = "\u{2191}";
const DOT: &str = " \u{00b7} ";

fn speed(n: u64) -> String {
    format!("{}/s", bytes(n))
}

fn percent(t: &Torrent) -> String {
    // Never "100%" before it is.
    format!("{:.0}%", if t.progress >= 1.0 { 100.0 } else { (t.progress * 100.0).floor() })
}

fn state_ink(s: TorrentState) -> Color32 {
    match s {
        TorrentState::Downloading | TorrentState::Seeding | TorrentState::Metadata => LIT,
        s if s.is_error() => DANGER,
        TorrentState::Stalled => GOLD,
        _ => TEXT_2,
    }
}

/// "Downloading · 45% of 9.2 GB · 8 min left"
fn progress_line(t: &Torrent) -> String {
    let mut parts = vec![t.state.label().to_owned()];
    if t.force_start && !t.state.is_stopped() {
        parts[0] += " (forced)";
    }
    if t.size > 0 {
        parts.push(if t.progress >= 1.0 { bytes(t.size) } else { format!("{} of {}", percent(t), bytes(t.size)) });
    }
    if t.state == TorrentState::Downloading {
        parts.extend(t.eta_seconds.map(time_left));
    }
    parts.join(DOT)
}

/// "↓ 11.4 MB/s · ↑ 300 KB/s · 12 seeds · 3 peers · radarr"
fn traffic_line(t: &Torrent) -> String {
    let mut parts = Vec::new();
    let quiet = t.state.is_stopped() || t.state.is_error();
    if t.down_speed > 0 {
        parts.push(format!("{DOWN} {}", speed(t.down_speed)));
    }
    if t.up_speed > 0 {
        parts.push(format!("{UP} {}", speed(t.up_speed)));
    }
    if !quiet {
        if t.progress < 1.0 {
            parts.push(format!("{} seed{}", t.seeds, if t.seeds == 1 { "" } else { "s" }));
        }
        parts.push(format!("{} peer{}", t.peers, if t.peers == 1 { "" } else { "s" }));
    }
    if !t.category.is_empty() {
        parts.push(t.category.clone());
    }
    parts.join(DOT)
}

/// Pause or continue, whichever applies.
fn run_button(t: &Torrent) -> (&'static str, &'static str, Action) {
    match t.state.is_stopped() || t.state.is_error() {
        true => ("Resume", ph::PLAY, Action::Resume(t.hash.clone())),
        false => ("Pause", ph::PAUSE, Action::Pause(t.hash.clone())),
    }
}

/// Part of the screen with a width of its own, for things that fill what they are given.
fn part(ui: &mut Ui, left: f32, width: f32) -> Ui {
    let s = ui.max_rect();
    ui.new_child(egui::UiBuilder::new().max_rect(Rect::from_min_size(pos2(left, s.top()), vec2(width, s.height()))))
}

impl Torrents {
    pub(crate) fn draw(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, mut y: f32, id: Id) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let q = &s.qbit;
        if q.config.is_none() {
            return set_up(ui, cx, y, "Connect qBittorrent", "See and manage what your server is downloading.", id);
        }
        y = trouble_with(ui, y, "qBittorrent", &q.sync);
        if let Some(e) = q.sync.error.as_ref().filter(|e| e.kind != ErrorKind::Offline && !q.sync.refreshing) {
            // Nothing more happens by itself.
            let settings = e.action == jellyglass_app::Action::OpenSettings;
            let r = Rect::from_min_size(pos2(left, y), vec2(150.0, 44.0));
            if settings && button(ui, cx, r, "Open settings", None, Tone::Accent, id.with("settings")) {
                cx.send(Msg::SelectTab(jellyglass_app::Tab::Settings));
            }
            let r = r.translate(vec2(if settings { 160.0 } else { 0.0 }, 0.0));
            if button(ui, cx, r, "Try again", None, Tone::Clear, id.with("again")) {
                cx.send(Msg::Refresh);
            }
            y = r.bottom() + 22.0;
        }
        if q.sync.value.is_none() {
            if q.sync.error.is_none() {
                spinner(ui, pos2(screen.center().x, y + 40.0), cx.time);
            }
            return y + 90.0;
        }
        y = self.totals(ui, cx, s, y, id);
        y = self.filters(ui, cx, s, y, id);
        if self.sorting {
            let labels = Sort::ALL.map(|k| if k == self.sort && self.reversed { format!("{} {UP}", k.label()) } else { k.label().to_owned() });
            let (below, chosen) = choices(ui, cx, y, &labels, Sort::ALL.iter().position(|k| *k == self.sort), id.with("sort"));
            if let Some(i) = chosen {
                (self.sort, self.reversed) = (Sort::ALL[i], false);
            }
            y = below + 8.0;
            if switch(ui, cx, Rect::from_min_size(pos2(left, y), vec2(w, SWITCH_ROW)), "Reverse order", self.reversed, id.with("reverse")) {
                self.reversed = !self.reversed;
            }
            y += SWITCH_ROW + 12.0;
        }
        let list = q.main.list(self.filter, self.sort, self.reversed);
        if list.is_empty() {
            return note(ui, y, if self.filter == Filter::All { "qBittorrent has no torrents." } else { "No torrents like that." });
        }
        let columns = if w >= 660.0 { 2 } else { 1 };
        let width = (w - 12.0 * (columns - 1) as f32) / columns as f32;
        for (i, t) in list.iter().enumerate() {
            let at = pos2(left + (i % columns) as f32 * (width + 12.0), y + (i / columns) as f32 * (ROW + 10.0));
            row(ui, cx, s, t, Rect::from_min_size(at, vec2(width, ROW)));
        }
        y + list.len().div_ceil(columns) as f32 * (ROW + 10.0) + 10.0
    }

    fn totals(&mut self, ui: &Ui, cx: &mut Cx, s: &State, y: f32, id: Id) -> f32 {
        let screen = ui.max_rect();
        let t = &s.qbit.main.totals;
        let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, 94.0));
        pane(ui, r, 24.0);
        let each = ((r.width() - 160.0) / 2.0).min(180.0);
        for (i, (arrow, now, limit)) in [(DOWN, t.down_speed, t.down_limit), (UP, t.up_speed, t.up_limit)].into_iter().enumerate() {
            let at = r.min + vec2(16.0 + i as f32 * each, 13.0);
            // Old speeds would look like current ones.
            let now = if s.qbit.sync.error.is_some() { "\u{2013}".to_owned() } else { speed(now) };
            text(ui.painter(), at, &format!("{arrow} {now}"), BODY_SEMI, TEXT, each - 4.0, 1);
            let limit = limit.map_or("No limit".to_owned(), |l| format!("of {}", speed(l)));
            text(ui.painter(), at + vec2(0.0, 21.0), &limit, CAPTION, TEXT_2, each - 4.0, 1);
        }
        let mut facts = Vec::new();
        facts.extend(t.free_space.map(|n| format!("{} free on the server", bytes(n))));
        if t.alternative_limits {
            facts.push("alternative limits".into());
        }
        let trouble = match t.connection.as_str() {
            "disconnected" => Some("not connected"),
            "firewalled" => Some("firewalled"),
            _ => None,
        };
        facts.extend(trouble.map(str::to_owned));
        text(ui.painter(), r.min + vec2(16.0, 64.0), &facts.join(DOT), CAPTION, if trouble.is_some() { GOLD } else { TEXT_2 }, r.width() - 32.0, 1);
        let c = pos2(r.right() - 30.0, r.top() + 32.0);
        if icon_button(ui, cx, c, "add torrent", ph::PLUS, TEXT, id.with("add")) {
            (self.link, self.wait) = (String::new(), false);
            cx.send(Msg::Show(Overlay::AddTorrent));
        }
        if icon_button(ui, cx, c - vec2(44.0, 0.0), "speed limits", ph::GAUGE, if t.alternative_limits { LIT } else { TEXT }, id.with("limits")) {
            self.limit = None;
            cx.send(Msg::Show(Overlay::TorrentLimits));
        }
        if icon_button(ui, cx, c - vec2(88.0, 0.0), "sort torrents", ph::SORT_ASCENDING, if self.sorting { LIT } else { TEXT }, id.with("sorting")) {
            self.sorting = !self.sorting;
        }
        r.bottom() + 14.0
    }

    fn filters(&mut self, ui: &Ui, cx: &mut Cx, s: &State, y: f32, id: Id) -> f32 {
        let screen = ui.max_rect();
        let row = id.with("filters");
        let start = screen.left() + MARGIN - cx.scroll.offset(row);
        let mut x = start;
        for f in Filter::ALL {
            let on = self.filter == f;
            let label = format!("{} {}", f.label(), s.qbit.main.count(f));
            let g = layout(ui.painter(), &label, LABEL, if on { ON_ACCENT } else { TEXT }, 200.0, 1);
            let r = Rect::from_min_size(pos2(x, y), vec2(g.size().x + 26.0, 36.0));
            if capsule(ui, cx, r, &format!("torrents {}", f.label()), g, on, row.with(f)) {
                self.filter = f;
            }
            x = r.right() + 8.0;
        }
        cx.scroll.region(row, Axis::X, Rect::from_min_size(pos2(screen.left(), y), vec2(screen.width(), 36.0)), x - start + 2.0 * MARGIN - 8.0);
        y + 50.0
    }

    pub(crate) fn draw_one(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, hash: &str, top: f32) -> f32 {
        let screen = ui.max_rect();
        let mut y = top + cx.insets.top + 78.0;
        let Some(t) = s.qbit.main.torrents.get(hash) else { return note(ui, y, "This torrent is no longer in qBittorrent.") };
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        y = text(ui.painter(), pos2(left, y), &t.name, TITLE, TEXT, w, 4).bottom() + 12.0;
        progress_bar(ui, Rect::from_min_size(pos2(left, y), vec2(w, 5.0)), t.progress as f32);
        y = text(ui.painter(), pos2(left, y + 12.0), &progress_line(t), LABEL, state_ink(t.state), w, 2).bottom();
        y = text(ui.painter(), pos2(left, y + 2.0), &traffic_line(t), CAPTION, TEXT_2, w, 2).bottom() + 16.0;
        y = trouble_with(ui, y, "qBittorrent", &s.qbit.sync);
        let details = s.qbit.details.as_ref().filter(|(h, _)| h == hash).map(|(_, l)| l);
        if screen.width() >= 2.0 * 360.0 {
            let half = screen.width() / 2.0;
            let a = self.controls(&mut part(ui, screen.left(), half + MARGIN / 2.0), cx, s, t, y);
            let b = contents(&mut part(ui, screen.left() + half - MARGIN / 2.0, half + MARGIN / 2.0), cx, details, y);
            a.max(b)
        } else {
            y = self.controls(ui, cx, s, t, y);
            contents(ui, cx, details, y)
        }
    }

    /// Everything that can be done with a torrent, and its numbers.
    fn controls(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, t: &Torrent, mut y: f32) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let (page, hash) = (cx.page, &t.hash);
        let half = (w - 10.0) / 2.0;
        let act = |ui: &Ui, cx: &mut Cx, r: Rect, label: &str, glyph: &str, tone: Tone, action: Action| {
            if s.qbit.is_busy(&action) {
                waiting(ui, r, cx.time);
            } else if button(ui, cx, r, label, Some((glyph, false)), tone, page.with(label)) {
                match action {
                    Action::Delete { hash, .. } => cx.send(Msg::Show(Overlay::ConfirmDeleteTorrent { hash })),
                    action => cx.send(Msg::Torrent(action)),
                }
            }
        };
        let r = Rect::from_min_size(pos2(left, y), vec2(half, 48.0));
        let (across, below) = (vec2(half + 10.0, 0.0), vec2(0.0, 58.0));
        let (label, glyph, action) = run_button(t);
        act(ui, cx, r, label, glyph, Tone::Accent, action);
        act(ui, cx, r.translate(across), "Delete", ph::TRASH, Tone::Danger, Action::Delete { hash: hash.clone(), files: false });
        act(ui, cx, r.translate(below), "Check files", ph::CHECK_CIRCLE, Tone::Clear, Action::Recheck(hash.clone()));
        act(ui, cx, r.translate(across + below), "Ask trackers", ph::BROADCAST, Tone::Clear, Action::Reannounce(hash.clone()));
        y = r.bottom() + below.y + 14.0;

        let r = card(ui, y, 1, 52.0).shrink2(vec2(16.0, 0.0));
        let force = Action::ForceStart { hash: hash.clone(), on: !t.force_start };
        // Shows what was asked for until the list does.
        if switch(ui, cx, r, "Force start", t.force_start != s.qbit.is_busy(&force), page.with("force")) {
            cx.send(Msg::Torrent(force));
        }
        y = text(ui.painter(), pos2(left + 2.0, r.bottom() + 6.0), "Runs at once, whatever the queue says.", CAPTION, TEXT_3, w, 2).bottom() + 16.0;

        if let Some(n) = t.queue_position.filter(|_| s.qbit.main.totals.queueing) {
            let r = card(ui, y, 1, 56.0);
            text(ui.painter(), pos2(r.left() + 16.0, r.center().y - 11.0), &format!("Queue: {n}"), BODY, TEXT, w - 210.0, 1);
            let moves = [(QueueMove::Top, "to the top", ph::CARET_DOUBLE_UP), (QueueMove::Up, "up", ph::CARET_UP), (QueueMove::Down, "down", ph::CARET_DOWN), (QueueMove::Bottom, "to the end", ph::CARET_DOUBLE_DOWN)];
            for (i, (to, name, glyph)) in moves.into_iter().enumerate() {
                let c = pos2(r.right() - 30.0 - (3 - i) as f32 * 44.0, r.center().y);
                let action = Action::Move { hash: hash.clone(), to };
                if icon_button(ui, cx, c, &format!("queue {name}"), glyph, if s.qbit.is_busy(&action) { TEXT_3 } else { TEXT }, page.with(("move", to))) {
                    cx.send(Msg::Torrent(action));
                }
            }
            y = r.bottom() + 20.0;
        }

        for (direction, now) in [(Direction::Down, t.down_limit), (Direction::Up, t.up_limit)] {
            let title = if direction == Direction::Down { "Download limit" } else { "Upload limit" };
            let set = |limit| Action::Limit { hash: hash.clone(), direction, limit };
            y = self.limit(ui, cx, s, y, title, now, set);
        }

        let seeds = |n: u64, all: Option<u64>| all.map_or(n.to_string(), |a| format!("{n} of {a}"));
        let added = DateTime::from_timestamp(t.added_on, 0).map(|d| d.with_timezone(&Local).format("%-d %b %Y, %H:%M").to_string());
        let rows = [
            ("Downloaded", bytes(t.downloaded)),
            ("Uploaded", bytes(t.uploaded)),
            ("Ratio", t.ratio.map_or("\u{221e}".into(), |r| format!("{r:.2}"))),
            ("Seeds", seeds(t.seeds, t.seeds_total)),
            ("Peers", seeds(t.peers, t.peers_total)),
            ("Category", if t.category.is_empty() { "None".into() } else { t.category.clone() }),
            ("Added", added.filter(|_| t.added_on > 0).unwrap_or_default()),
            ("Folder", t.save_path.clone()),
        ];
        const LINE: f32 = 42.0;
        let r = card(ui, y, rows.len(), LINE);
        for (i, (name, value)) in rows.iter().enumerate() {
            let at = r.top() + i as f32 * LINE + 10.0;
            text(ui.painter(), pos2(r.left() + 16.0, at), name, BODY, TEXT_2, 110.0, 1);
            let g = layout(ui.painter(), value, BODY, TEXT, w - 140.0, 1);
            ui.painter().galley(pos2(r.right() - 16.0 - g.size().x, at), g, TEXT);
        }
        r.bottom() + 26.0
    }

    /// Choose a speed limit, or type one. Returns the y below.
    #[allow(clippy::too_many_arguments)]
    fn limit(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, y: f32, title: &str, now: Limit, set: impl Fn(Limit) -> Action) -> f32 {
        const MB: u64 = 1 << 20;
        let screen = ui.max_rect();
        let id = cx.page.with(title);
        text(ui.painter(), pos2(screen.left() + MARGIN, y), title, BODY_SEMI, TEXT, screen.width() - 80.0, 1);
        if s.qbit.is_busy(&set(None)) {
            spinner(ui, pos2(screen.right() - MARGIN - 12.0, y + 11.0), cx.time);
        }
        let mut options: Vec<Limit> = vec![None, Some(MB / 2), Some(MB), Some(2 * MB), Some(5 * MB), Some(10 * MB)];
        if !options.contains(&now) {
            options.push(now);
            options.sort();
        }
        let typing = self.limit.as_ref().is_some_and(|l| l.0 == id);
        let mut labels: Vec<String> = options.iter().map(|l| l.map_or("None".into(), speed)).collect();
        labels.push("Other".into());
        let on = if typing { options.len() } else { options.iter().position(|l| *l == now).unwrap_or(0) };
        let ask = |cx: &mut Cx, limit: Limit| cx.send(Msg::Torrent(set(limit)));
        let first = cx.trace_len();
        let (mut y, chosen) = choices(ui, cx, y + 30.0, &labels, Some(on), id);
        cx.prefix_marks(first, title);
        match chosen {
            Some(i) if i == options.len() => self.limit = Some((id, String::new())),
            Some(i) => {
                self.limit = None;
                ask(cx, options[i]);
            }
            None => {}
        }
        if let Some((_, typed)) = self.limit.as_mut().filter(|l| l.0 == id) {
            let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y + 10.0), vec2(screen.width() - 2.0 * MARGIN - 90.0, 52.0));
            let entered = field(ui, cx, r, if title.contains("ownload") { "limit-down" } else { "limit-up" }, typed, "MB/s, e.g. 3.5", Keyboard::Plain, false);
            let value = megabytes(typed);
            let b = Rect::from_min_size(pos2(r.right() + 10.0, r.top() + 2.0), vec2(80.0, 48.0));
            let pressed = button(ui, cx, b, "Set", None, if value.is_some() { Tone::Accent } else { Tone::Clear }, id.with("set"));
            y = r.bottom();
            if let Some(n) = value.filter(|_| pressed || entered) {
                ui.memory_mut(|m| m.stop_text_input());
                self.limit = None;
                ask(cx, Some(n));
            }
        }
        y + 22.0
    }

    pub(crate) fn draw_limits(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, top: f32) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let t = &s.qbit.main.totals;
        let mut y = top + cx.insets.top + 78.0;
        y = text(ui.painter(), pos2(left, y), "All torrents together", TITLE, TEXT, w, 2).bottom() + 16.0;
        y = trouble_with(ui, y, "qBittorrent", &s.qbit.sync);
        let r = card(ui, y, 1, 52.0).shrink2(vec2(16.0, 0.0));
        let toggle = Action::AlternativeLimits(!t.alternative_limits);
        if switch(ui, cx, r, "Alternative limits", t.alternative_limits != s.qbit.is_busy(&toggle), cx.page.with("alternative")) {
            cx.send(Msg::Torrent(toggle));
        }
        let hint = "A second pair of limits in qBittorrent, for example for the evening. While they are on, the choices below change them.";
        y = text(ui.painter(), pos2(left + 2.0, r.bottom() + 6.0), hint, CAPTION, TEXT_3, w - 4.0, 4).bottom() + 20.0;
        for (direction, now) in [(Direction::Down, t.down_limit), (Direction::Up, t.up_limit)] {
            let title = match (direction, t.alternative_limits) {
                (Direction::Down, false) => "Download limit",
                (Direction::Up, false) => "Upload limit",
                (Direction::Down, true) => "Alternative download limit",
                (Direction::Up, true) => "Alternative upload limit",
            };
            y = self.limit(ui, cx, s, y, title, now, |limit| Action::GlobalLimit { direction, limit });
        }
        y
    }

    pub(crate) fn draw_add(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, top: f32) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let mut y = top + cx.insets.top + 78.0;
        y = text(ui.painter(), pos2(left, y), "Add to qBittorrent", TITLE, TEXT, w, 2).bottom() + 16.0;
        let r = Rect::from_min_size(pos2(left, y), vec2(w, 52.0));
        let entered = field(ui, cx, r, "torrent-link", &mut self.link, "Magnet link or .torrent address", Keyboard::Address, true);
        let good = is_link(&self.link);
        let hint = match good || self.link.trim().is_empty() {
            true => "Only add what you are allowed to download.",
            false => "This is no magnet link, web address or info hash.",
        };
        y = text(ui.painter(), pos2(left + 2.0, r.bottom() + 8.0), hint, CAPTION, if good || self.link.is_empty() { TEXT_3 } else { GOLD }, w, 2).bottom() + 18.0;
        let known = &s.qbit.main.categories;
        if !known.contains(&self.category) {
            self.category.clear();
        }
        if !known.is_empty() {
            text(ui.painter(), pos2(left, y), "Category", BODY_SEMI, TEXT, w, 1);
            let names: Vec<&str> = std::iter::once("").chain(known.iter().map(String::as_str)).collect();
            let labels: Vec<&str> = names.iter().map(|n| if n.is_empty() { "None" } else { n }).collect();
            let (below, chosen) = choices(ui, cx, y + 30.0, &labels, names.iter().position(|n| *n == self.category), cx.page.with("category"));
            if let Some(i) = chosen {
                self.category = names[i].to_owned();
            }
            y = below + 18.0;
        }
        let r = card(ui, y, 1, 52.0).shrink2(vec2(16.0, 0.0));
        if switch(ui, cx, r, "Start right away", !self.wait, cx.page.with("start")) {
            self.wait = !self.wait;
        }
        let r = Rect::from_min_size(pos2(left, r.bottom() + 20.0), vec2(w, 50.0));
        let action = Action::Add { link: self.link.trim().to_owned(), category: self.category.clone(), paused: self.wait };
        if s.qbit.is_busy(&action) {
            waiting(ui, r, cx.time);
        } else if (button(ui, cx, r, "Add", None, if good { Tone::Accent } else { Tone::Clear }, cx.page.with("add")) || entered) && good {
            ui.memory_mut(|m| m.stop_text_input());
            cx.send(Msg::Torrent(action));
        }
        r.bottom() + 24.0
    }
}

/// "3.5" or "3,5" MB/s in bytes. qBittorrent counts in a 32-bit number.
fn megabytes(typed: &str) -> Option<u64> {
    let n: f64 = typed.trim().replace(',', ".").parse().ok()?;
    ((0.001..2000.0).contains(&n)).then_some((n * 1048576.0) as u64)
}

const ROW: f32 = 122.0;

fn row(ui: &Ui, cx: &mut Cx, s: &State, t: &Torrent, r: Rect) {
    if !ui.is_rect_visible(r) {
        return;
    }
    let id = Id::unique(("torrent-row", &t.hash));
    let (tapped, k) = tap(ui, cx, r, id);
    let r = scaled(r, k);
    pane(ui, r, 20.0);
    cx.mark(&format!("torrent {}", t.name), Rect::from_min_size(r.min, vec2(r.width() - 60.0, r.height())));
    let (x, w) = (r.left() + 14.0, r.width() - 28.0);
    text(ui.painter(), pos2(x, r.top() + 12.0), &t.name, LABEL, TEXT, w - 50.0, 2);
    let (label, glyph, action) = run_button(t);
    let c = pos2(r.right() - 32.0, r.top() + 31.0);
    if s.qbit.is_busy(&action) {
        spinner(ui, c, cx.time);
    } else if icon_button(ui, cx, c, &format!("{label} {}", t.name), glyph, TEXT, id.with("run")) {
        cx.send(Msg::Torrent(action));
    }
    progress_bar(ui, Rect::from_min_size(pos2(x, r.top() + 61.0), vec2(w, 4.0)), t.progress as f32);
    text(ui.painter(), pos2(x, r.top() + 73.0), &progress_line(t), CAPTION, state_ink(t.state), w, 1);
    text(ui.painter(), pos2(x, r.top() + 92.0), &traffic_line(t), CAPTION, TEXT_2, w, 1);
    if tapped {
        cx.send(Msg::Show(Overlay::Torrent { hash: t.hash.clone() }));
    }
}

/// Files and trackers.
fn contents(ui: &mut Ui, cx: &mut Cx, details: Option<&Load<jellyglass_app::qbit::Details>>, mut y: f32) -> f32 {
    let screen = ui.max_rect();
    let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
    let Some(load) = details else { return y };
    y = trouble_with(ui, y, "qBittorrent", load);
    let Some(d) = &load.value else {
        if load.error.is_none() {
            spinner(ui, pos2(screen.center().x, y + 20.0), cx.time);
        }
        return y + 60.0;
    };
    let heading = |ui: &Ui, y: f32, name: &str| {
        text(ui.painter(), pos2(left, y), name, HEADING, TEXT, w, 1);
        y + 36.0
    };
    y = heading(ui, y, &if d.files.is_empty() { "Files".to_owned() } else { format!("Files {}", d.files.len()) });
    if d.files.is_empty() {
        y = note(ui, y, "Not known yet.");
    }
    const LINE: f32 = 62.0;
    for f in &d.files {
        let r = Rect::from_min_size(pos2(left, y), vec2(w, LINE));
        y += LINE;
        if !ui.is_rect_visible(r) {
            continue;
        }
        let ink = if f.skipped { TEXT_3 } else { TEXT };
        text(ui.painter(), r.min, f.name.rsplit('/').next().unwrap_or(&f.name), LABEL, ink, w, 1);
        let mut facts = vec![bytes(f.size)];
        facts.push(if f.skipped { "not downloaded".into() } else { format!("{:.0}%", (f.progress * 100.0).floor()) });
        facts.extend(f.name.rsplit_once('/').map(|(folder, _)| folder.to_owned()));
        text(ui.painter(), r.min + vec2(0.0, 19.0), &facts.join(DOT), CAPTION, if f.skipped { TEXT_3 } else { TEXT_2 }, w, 1);
        if !f.skipped {
            progress_bar(ui, Rect::from_min_size(r.min + vec2(0.0, 42.0), vec2(w, 3.0)), f.progress as f32);
        }
    }
    y = heading(ui, y + 16.0, "Trackers");
    for t in &d.trackers {
        let ink = match t.status {
            TrackerStatus::Working => LIT,
            TrackerStatus::Failing => DANGER,
            _ => TEXT_3,
        };
        text(ui.painter(), pos2(left, y), &t.name, LABEL, TEXT, w - 120.0, 1);
        let g = layout(ui.painter(), t.status.label(), CAPTION, ink, 116.0, 1);
        ui.painter().galley(pos2(left + w - g.size().x, y + 1.0), g, ink);
        let mut facts = Vec::new();
        if t.status != TrackerStatus::Off {
            facts.extend(t.seeds.map(|n| format!("{n} seeds")));
            facts.extend(t.peers.map(|n| format!("{n} peers")));
        }
        if !t.message.is_empty() {
            facts.push(t.message.clone());
        }
        y = text(ui.painter(), pos2(left, y + 19.0), &facts.join(DOT), CAPTION, TEXT_2, w, 2).bottom() + 12.0;
    }
    y + 10.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_limits() {
        assert_eq!(megabytes(" 3,5 "), Some(3_670_016));
        assert_eq!(megabytes("1"), Some(1 << 20));
        for bad in ["", "0", "-1", "abc", "5000", "NaN", "inf"] {
            assert_eq!(megabytes(bad), None, "{bad}");
        }
    }

    #[test]
    fn lines() {
        let t = Torrent { state: TorrentState::Downloading, progress: 0.9999, size: 1 << 30, down_speed: 2 << 20, seeds: 1, peers: 2, eta_seconds: Some(90), category: "tv".into(), ..Default::default() };
        assert_eq!(progress_line(&t), "Downloading \u{b7} 99% of 1.0 GB \u{b7} 2 min left");
        assert_eq!(traffic_line(&t), "\u{2193} 2.0 MB/s \u{b7} 1 seed \u{b7} 2 peers \u{b7} tv");
        let t = Torrent { state: TorrentState::Finished, progress: 1.0, size: 1 << 30, ..Default::default() };
        assert_eq!((progress_line(&t), traffic_line(&t)), ("Finished \u{b7} 1.0 GB".into(), String::new()));
    }
}
