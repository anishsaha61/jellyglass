//! Sonarr and Radarr: search and add, queue, missing, calendar.

use super::{title, torrents::Torrents};
use crate::{images::Art, scroll::Axis, theme::*, widgets::*, Cx, Keyboard};
use chrono::{DateTime, Datelike, Local, NaiveDate};
use egui::{pos2, vec2, Color32, Id, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{
    qbit::Filter,
    arr::{format, names::episode_code, ActionState, CalendarEntry, Command, Image, MissingEntry, QueueItem, QueueState, ReleaseTarget, Service},
    ArrAction, Load, Media, Msg, Overlay, Section, State, Tab,
};
use std::collections::HashSet;

pub(crate) const BOTH: [Service; 2] = [Service::Radarr, Service::Sonarr];
const SECTIONS: [(Section, &str); 5] = [(Section::Search, "Search"), (Section::Queue, "Queue"), (Section::Torrents, "Torrents"), (Section::Missing, "Missing"), (Section::Calendar, "Calendar")];

#[derive(Default)]
pub struct Requests {
    text: String,
    /// Series whose missing episodes are listed.
    open: HashSet<i64>,
}

fn kind(service: Service) -> &'static str {
    match service {
        Service::Radarr => "Films",
        Service::Sonarr => "Series",
    }
}

impl Requests {
    pub(crate) fn draw(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, torrents: &mut Torrents, top: f32, id: Id) -> f32 {
        let mut y = title(ui, cx, top, "Requests");
        let arr = BOTH.iter().any(|v| s.requests.server(*v).config.is_some());
        if !arr && s.qbit.config.is_none() {
            return set_up(ui, cx, y, "Connect your servers", "Radarr, Sonarr and qBittorrent.", id);
        }
        super::home::pull_to_refresh(ui, cx, id);
        y = self.sections(ui, cx, s, y, id);
        if s.requests.section == Section::Torrents {
            return torrents.draw(ui, cx, s, y, id);
        }
        if !arr {
            return set_up(ui, cx, y, "Connect Radarr and Sonarr", "Search, add and follow films and series from here.", id);
        }
        match s.requests.section {
            Section::Torrents => y,
            Section::Search => self.search(ui, cx, s, y, id),
            Section::Queue => queue(ui, cx, s, y, id),
            Section::Missing => self.missing(ui, cx, s, y, id),
            Section::Calendar => calendar(ui, cx, s, y),
        }
    }

    fn sections(&self, ui: &Ui, cx: &mut Cx, s: &State, y: f32, id: Id) -> f32 {
        let screen = ui.max_rect();
        let row = id.with("sections");
        let start = screen.left() + MARGIN - cx.scroll.offset(row);
        let mut x = start;
        for (section, name) in SECTIONS {
            let count: usize = match section {
                Section::Queue => BOTH.iter().filter_map(|v| s.requests.server(*v).queue.value.as_ref()).map(|q| q.total).sum(),
                Section::Torrents => s.qbit.main.count(Filter::Downloading),
                _ => 0,
            };
            let label = if count > 0 { format!("{name} {count}") } else { name.to_owned() };
            let on = s.requests.section == section;
            let g = layout(ui.painter(), &label, LABEL, if on { ON_ACCENT } else { TEXT }, 200.0, 1);
            let r = Rect::from_min_size(pos2(x, y), vec2(g.size().x + 30.0, 40.0));
            if capsule(ui, cx, r, &format!("section {name}"), g, on, row.with(name)) {
                cx.scroll.reset(id);
                cx.send(Msg::OpenSection(section));
            }
            x = r.right() + 8.0;
        }
        cx.scroll.region(row, Axis::X, Rect::from_min_size(pos2(screen.left(), y), vec2(screen.width(), 40.0)), x - start + 2.0 * MARGIN - 8.0);
        y + 58.0
    }

    fn search(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, y: f32, id: Id) -> f32 {
        let screen = ui.max_rect();
        let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, 52.0));
        let before = self.text.clone();
        let entered = field(ui, cx, r, "lookup", &mut self.text, "Film or series to add", Keyboard::Search, false);
        if self.text != before {
            cx.send(Msg::LookupInput(self.text.clone()));
        }
        if entered {
            ui.memory_mut(|m| m.stop_text_input());
        }
        let mut y = r.bottom() + 20.0;
        if self.text.trim().chars().count() < 2 {
            return y;
        }
        for service in BOTH {
            let server = s.requests.server(service);
            if server.config.is_none() {
                continue;
            }
            y = section_title(ui, y, kind(service));
            y = trouble(ui, y, service, &server.lookup);
            match &server.lookup.value {
                None if server.lookup.error.is_none() => {
                    spinner(ui, pos2(screen.center().x, y + 14.0), cx.time);
                    y += 50.0;
                }
                None => {}
                Some(found) if found.is_empty() => y = note(ui, y, "Nothing found."),
                Some(found) => {
                    for (i, m) in found.iter().take(30).enumerate() {
                        y = lookup_row(ui, cx, service, i, m, y, id.with((service, i)));
                    }
                }
            }
            y += 14.0;
        }
        y
    }

    fn missing(&mut self, ui: &Ui, cx: &mut Cx, s: &State, mut y: f32, id: Id) -> f32 {
        let screen = ui.max_rect();
        for service in BOTH {
            let server = s.requests.server(service);
            if server.config.is_none() {
                continue;
            }
            let load = &server.missing;
            let label = match &load.value {
                Some(m) => format!("{} {}{}", kind(service), m.total, if m.truncated { "+" } else { "" }),
                None => kind(service).to_owned(),
            };
            y = section_title(ui, y, &label);
            y = trouble(ui, y, service, load);
            let Some(m) = &load.value else {
                if load.error.is_none() {
                    spinner(ui, pos2(screen.center().x, y + 14.0), cx.time);
                    y += 60.0;
                }
                continue;
            };
            if m.items.is_empty() {
                y = note(ui, y, "Nothing is missing.");
                continue;
            }
            let all = match service {
                Service::Radarr => Command::MissingMoviesSearch,
                Service::Sonarr => Command::MissingEpisodeSearch,
            };
            let c = pos2(screen.right() - MARGIN - 20.0, y - 26.0);
            command_button(ui, cx, s, service, all, &format!("search all {}", kind(service)), c, id.with(("all", service)));
            for e in &m.items {
                y = self.missing_row(ui, cx, s, e, y, id.with((service, e.id)));
            }
            y += 16.0;
        }
        y
    }

    fn missing_row(&mut self, ui: &Ui, cx: &mut Cx, s: &State, e: &MissingEntry, y: f32, id: Id) -> f32 {
        let screen = ui.max_rect();
        let right = screen.right() - MARGIN - 20.0;
        let series = e.service == Service::Sonarr;
        let open = series && self.open.contains(&e.id);
        let mut end = y + ROW;
        let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, ROW - 10.0));
        if ui.is_rect_visible(r) {
            let mut pressed = 1.0;
            if series {
                let tapped;
                (tapped, pressed) = tap(ui, cx, r, id);
                cx.mark(&e.title, Rect::from_min_size(r.min, vec2(r.width() - 100.0, r.height())));
                if tapped && !self.open.remove(&e.id) {
                    self.open.insert(e.id);
                }
            }
            entry(ui, cx, r, Art::poster(e.service, &e.images), &e.title, &e.subtitle, "", r.width() - 158.0);
            let c = pos2(right, r.center().y);
            let command = if series { Command::EpisodeSearch(e.episodes.iter().map(|x| x.id).collect()) } else { Command::MoviesSearch(vec![e.id]) };
            command_button(ui, cx, s, e.service, command, &format!("search {}", e.title), c - vec2(44.0, 0.0), id.with("search"));
            if series {
                let p = &over(ui);
                let ink = round_control(p, c, 18.0, pressed, Tone::Clear);
                icon(p, c, if open { ph::CARET_UP } else { ph::CARET_DOWN }, 17.0, ink, false);
            } else {
                releases_button(ui, cx, ReleaseTarget::Movie { movie_id: e.id }, &e.title, c, id.with("releases"));
            }
        }
        if !open {
            return end;
        }
        let mut season = None;
        for x in &e.episodes {
            if x.season_number != season {
                season = x.season_number;
                let name = season.map_or("Episodes".into(), |n| if n == 0 { "Specials".to_owned() } else { format!("Season {n}") });
                let line = Rect::from_min_size(pos2(r.left() + 58.0, end), vec2(r.width() - 58.0, 44.0));
                if ui.is_rect_visible(line) {
                    text(ui.painter(), line.left_center() - vec2(0.0, 9.0), &name, LABEL, TEXT_2, 200.0, 1);
                    if let Some(n) = season {
                        let title = format!("{} \u{00b7} {name}", e.title);
                        releases_button(ui, cx, ReleaseTarget::Season { series_id: e.id, season_number: n }, &title, pos2(right, line.center().y), id.with(("season", n)));
                    }
                }
                end += 44.0;
            }
            let line = Rect::from_min_size(pos2(r.left() + 58.0, end), vec2(r.width() - 58.0, 46.0));
            if ui.is_rect_visible(line) {
                let code = episode_code(x.season_number, x.episode_number);
                let name = format!("{code} \u{00b7} {}", x.title.as_deref().unwrap_or("Unnamed"));
                text(ui.painter(), line.left_center() - vec2(0.0, 9.0), &name, BODY, TEXT, line.width() - 100.0, 1);
                let title = format!("{} \u{00b7} {code}", e.title);
                let c = pos2(right, line.center().y);
                command_button(ui, cx, s, Service::Sonarr, Command::EpisodeSearch(vec![x.id]), &format!("search {title}"), c - vec2(44.0, 0.0), id.with(("episode", x.id)));
                releases_button(ui, cx, ReleaseTarget::Episode { episode_id: x.id }, &title, c, id.with(("pick", x.id)));
            }
            end += 46.0;
        }
        end + 10.0
    }
}

const ROW: f32 = 84.0;

fn section_title(ui: &Ui, y: f32, name: &str) -> f32 {
    let s = ui.max_rect();
    text(ui.painter(), pos2(s.left() + MARGIN, y), name, HEADING, TEXT, s.width() - 120.0, 1);
    y + 40.0
}

/// Nothing to show before a server is connected.
pub(crate) fn set_up(ui: &Ui, cx: &mut Cx, y: f32, what: &str, why: &str, id: Id) -> f32 {
    let screen = ui.max_rect();
    let at = |dy: f32| pos2(screen.center().x, y + dy);
    icon(ui.painter(), at(90.0), ph::STACK_PLUS, 44.0, TEXT_3, false);
    centred(ui.painter(), at(136.0), what, HEADING, TEXT, screen.width() - 40.0);
    centred(ui.painter(), at(162.0), why, BODY, TEXT_2, screen.width() - 40.0);
    if button(ui, cx, Rect::from_center_size(at(212.0), vec2(180.0, 48.0)), "Set up", None, Tone::Accent, id.with("setup")) {
        cx.send(Msg::SelectTab(Tab::Settings));
    }
    y + 250.0
}

/// What went wrong with a server, with its advice. Returns the y below.
pub(crate) fn trouble<T>(ui: &Ui, y: f32, service: Service, load: &Load<T>) -> f32 {
    trouble_with(ui, y, service.label(), load)
}

pub(crate) fn trouble_with<T>(ui: &Ui, y: f32, name: &str, load: &Load<T>) -> f32 {
    let Some(e) = load.error.as_ref().filter(|_| !load.refreshing) else { return y };
    let s = ui.max_rect();
    let w = s.width() - 2.0 * MARGIN;
    let y = text(ui.painter(), pos2(s.left() + MARGIN, y), &e.message, LABEL, DANGER, w, 3).bottom() + 2.0;
    let hint = if e.detail.is_empty() { format!("Check {name} in Settings.") } else { e.detail.clone() };
    text(ui.painter(), pos2(s.left() + MARGIN, y), &hint, CAPTION, TEXT_2, w, 5).bottom() + 16.0
}

/// Poster, title and up to two smaller lines.
#[allow(clippy::too_many_arguments)]
fn entry(ui: &Ui, cx: &mut Cx, r: Rect, art: Option<Art>, title: &str, line: &str, more: &str, width: f32) {
    let poster = Rect::from_min_size(r.min, vec2(48.0, 72.0));
    picture(ui, cx, poster, art, 8.0);
    let x = poster.right() + 12.0;
    let t = text(ui.painter(), pos2(x, r.top() + 4.0), title, BODY_SEMI, TEXT, width, 2);
    let rows = if t.height() > 30.0 { 1 } else { 2 };
    let l = text(ui.painter(), pos2(x, t.bottom()), line, CAPTION, TEXT_2, width, rows);
    if !more.is_empty() && l.bottom() + CAPTION.1 <= poster.bottom() + 4.0 {
        text(ui.painter(), pos2(x, l.bottom()), more, CAPTION, TEXT_3, width, 1);
    }
}

fn poster_of(m: &Media) -> &[Image] {
    match m {
        Media::Movie(m) => &m.images,
        Media::Series(s) => &s.images,
    }
}

pub(crate) fn year_of(m: &Media) -> Option<i64> {
    match m {
        Media::Movie(m) => m.year,
        Media::Series(s) => s.year,
    }
}

pub(crate) fn poster_art(service: Service, m: &Media) -> Option<Art> {
    Art::poster(service, poster_of(m))
}

fn lookup_row(ui: &Ui, cx: &mut Cx, service: Service, index: usize, m: &Media, y: f32, id: Id) -> f32 {
    let screen = ui.max_rect();
    let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, ROW - 10.0));
    if !ui.is_rect_visible(r) {
        return y + ROW;
    }
    let overview = match m {
        Media::Movie(m) => m.overview.as_deref(),
        Media::Series(s) => s.overview.as_deref(),
    };
    let year = year_of(m).map(|y| y.to_string()).unwrap_or_default();
    entry(ui, cx, r, poster_art(service, m), m.title(), &year, overview.unwrap_or_default(), r.width() - 154.0);
    let c = r.right_center() - vec2(40.0, 0.0);
    match m.id() {
        None => {
            let b = Rect::from_center_size(c, vec2(80.0, 40.0));
            if button(ui, cx, b, "Add", None, Tone::Clear, id.with("add")) {
                cx.send(Msg::Show(Overlay::AddMedia { service, index }));
            }
            cx.mark(&format!("add {}", m.title()), b);
        }
        Some(added) => {
            centred(ui.painter(), c - vec2(0.0, 20.0), if service == Service::Radarr { "In Radarr" } else { "In Sonarr" }, CAPTION, ACCENT, 90.0);
            if icon_button(ui, cx, c + vec2(if service == Service::Radarr { -22.0 } else { 0.0 }, 10.0), &format!("open {}", m.title()), ph::PLAY, TEXT, id.with("open")) {
                cx.send(Msg::FindInJellyfin { service, title: m.title().to_owned(), year: year_of(m) });
            }
            if service == Service::Radarr {
                releases_button(ui, cx, ReleaseTarget::Movie { movie_id: added }, m.title(), c + vec2(22.0, 10.0), id.with("releases"));
            }
        }
    }
    y + ROW
}

/// Opens the interactive search.
pub(crate) fn releases_button(ui: &Ui, cx: &mut Cx, target: ReleaseTarget, title: &str, centre: egui::Pos2, id: Id) {
    if icon_button(ui, cx, centre, &format!("releases {title}"), ph::LIST_MAGNIFYING_GLASS, TEXT, id) {
        cx.send(Msg::FindReleases { target, title: title.to_owned() });
    }
}

/// Tells the server to search by itself. Shows whether it was told.
#[allow(clippy::too_many_arguments)]
fn command_button(ui: &Ui, cx: &mut Cx, s: &State, service: Service, command: Command, name: &str, centre: egui::Pos2, id: Id) {
    let action = ArrAction::Command(command);
    match s.requests.sent.state(&action.key(service)) {
        Some(ActionState::Pending) => spinner(ui, centre, cx.time),
        Some(ActionState::Sent) => done_bead(ui, centre),
        _ => {
            if icon_button(ui, cx, centre, name, ph::MAGNIFYING_GLASS, TEXT, id) {
                cx.send(Msg::Arr(service, action));
            }
        }
    }
}

fn queue(ui: &Ui, cx: &mut Cx, s: &State, mut y: f32, id: Id) -> f32 {
    let screen = ui.max_rect();
    let mut shown = 0;
    let mut loading = false;
    for service in BOTH {
        let server = s.requests.server(service);
        if server.config.is_none() {
            continue;
        }
        y = trouble(ui, y, service, &server.queue);
        loading |= server.queue.is_loading();
        let Some(q) = &server.queue.value else { continue };
        // A season pack is one download with a row per episode.
        let mut seen: HashSet<&str> = HashSet::new();
        for item in &q.items {
            let pack = item.download_id.as_deref().map_or(1, |d| q.items.iter().filter(|i| i.download_id.as_deref() == Some(d)).count());
            if pack > 1 && !seen.insert(item.download_id.as_deref().unwrap_or_default()) {
                continue;
            }
            y = queue_row(ui, cx, item, pack, y, id.with((service, item.id)));
            shown += 1;
        }
        if q.total > q.items.len() {
            y = note(ui, y, &format!("And {} more in {}.", q.total - q.items.len(), service.label()));
        }
    }
    if shown == 0 {
        if loading {
            spinner(ui, pos2(screen.center().x, y + 40.0), cx.time);
        } else {
            y = note(ui, y, "Nothing is being downloaded on the server.");
        }
    }
    y + 40.0
}

fn queue_row(ui: &Ui, cx: &mut Cx, q: &QueueItem, pack: usize, y: f32, id: Id) -> f32 {
    const HEIGHT: f32 = 112.0;
    let screen = ui.max_rect();
    let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, HEIGHT - 14.0));
    if !ui.is_rect_visible(r) {
        return y + HEIGHT;
    }
    let problem = q.error_message.as_deref().or(q.messages.first().map(String::as_str)).filter(|m| !m.is_empty());
    let label = if pack > 1 { format!("{pack} episodes") } else { q.episode_label.clone().unwrap_or_default() };
    let source = [q.quality.clone(), q.indexer.clone()].into_iter().flatten().collect::<Vec<_>>().join(" \u{00b7} ");
    let (label, details) = if label.is_empty() { (source, String::new()) } else { (label, source) };
    entry(ui, cx, r, Art::poster(q.service, &q.images), &q.title, &label, &details, r.width() - 116.0);
    cx.mark(&format!("queue {}", q.title), Rect::from_min_size(r.min, vec2(r.width() - 60.0, 72.0)));
    if icon_button(ui, cx, pos2(r.right() - 20.0, r.top() + 30.0), &format!("remove {}", q.title), ph::X, TEXT_2, id.with("remove")) {
        cx.send(Msg::Show(Overlay::ConfirmRemoveFromQueue { service: q.service, id: q.id }));
    }
    let (word, bad) = match q.state {
        QueueState::Downloading => ("Downloading", false),
        QueueState::Queued => ("Waiting", false),
        QueueState::Paused => ("Paused", false),
        QueueState::Warning => ("Needs attention", true),
        QueueState::Failed => ("Failed", true),
        QueueState::Completed => ("Downloaded", false),
        QueueState::Importing => ("Importing", false),
        QueueState::Unknown => ("Unknown", false),
    };
    let mut parts = vec![word.to_owned()];
    if bad {
        parts.extend(problem.map(str::to_owned));
    } else {
        parts.extend(q.progress.map(|p| format!("{:.0}%", p * 100.0)));
        parts.extend(q.size.map(format::bytes));
        parts.extend(q.time_left.as_deref().filter(|_| q.state == QueueState::Downloading).map(|t| format!("{} left", format::time_left(t))));
    }
    progress_bar(ui, Rect::from_min_size(pos2(r.left() + 60.0, r.top() + 72.0), vec2(r.width() - 60.0, 4.0)), q.progress.unwrap_or(0.0) as f32);
    text(ui.painter(), pos2(r.left() + 60.0, r.top() + 79.0), &parts.join(" \u{00b7} "), CAPTION, if bad { GOLD } else { TEXT_2 }, r.width() - 60.0, 1);
    y + HEIGHT
}

fn day_name(day: NaiveDate, today: NaiveDate) -> String {
    match (day - today).num_days() {
        -1 => "Yesterday".into(),
        0 => "Today".into(),
        1 => "Tomorrow".into(),
        _ if day.year() == today.year() => day.format("%A, %-d %B").to_string(),
        _ => day.format("%A, %-d %B %Y").to_string(),
    }
}

fn calendar(ui: &Ui, cx: &mut Cx, s: &State, mut y: f32) -> f32 {
    let screen = ui.max_rect();
    let mut all: Vec<&CalendarEntry> = Vec::new();
    let mut loading = false;
    for service in BOTH {
        let server = s.requests.server(service);
        if server.config.is_none() {
            continue;
        }
        y = trouble(ui, y, service, &server.calendar);
        loading |= server.calendar.is_loading();
        all.extend(server.calendar.value.iter().flatten());
    }
    if all.is_empty() {
        if loading {
            spinner(ui, pos2(screen.center().x, y + 40.0), cx.time);
            return y + 80.0;
        }
        return note(ui, y, "Nothing comes out in the next 30 days.");
    }
    all.sort_by_key(|e| e.timestamp);
    let today = Local::now().date_naive();
    let mut last = None;
    for e in all {
        let at = DateTime::from_timestamp(e.timestamp, 0).map(|t| t.with_timezone(&Local));
        let day = at.map(|t| t.date_naive());
        if day != last {
            last = day;
            y = section_title(ui, y + 6.0, &day.map_or("Some time".into(), |d| day_name(d, today)));
        }
        let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, ROW - 10.0));
        if ui.is_rect_visible(r) {
            // Radarr only knows days; a clock time would be made up.
            let time = at.filter(|_| e.service == Service::Sonarr).map(|t| t.format("%H:%M").to_string()).unwrap_or_default();
            entry(ui, cx, r, Art::poster(e.service, &e.images), &e.title, &e.subtitle, &time, r.width() - 110.0);
            let c = r.right_center() - vec2(20.0, 0.0);
            if e.has_file {
                icon(ui.painter(), c, ph::CHECK_CIRCLE, 22.0, ACCENT, true);
            } else if day.is_some_and(|d| d < today) {
                icon(ui.painter(), c, ph::WARNING, 20.0, GOLD, false);
            } else {
                icon(ui.painter(), c, ph::CLOCK, 20.0, Color32::from_white_alpha(120), false);
            }
        }
        y += ROW;
    }
    y
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_are_named_relative_to_today() {
        let d = |m, d| NaiveDate::from_ymd_opt(2026, m, d).unwrap();
        assert_eq!(day_name(d(12, 30), d(12, 30)), "Today");
        assert_eq!(day_name(d(12, 31), d(12, 30)), "Tomorrow");
        assert_eq!(day_name(d(12, 25), d(12, 30)), "Friday, 25 December");
        assert_eq!(day_name(NaiveDate::from_ymd_opt(2027, 1, 2).unwrap(), d(12, 30)), "Saturday, 2 January 2027");
    }
}
