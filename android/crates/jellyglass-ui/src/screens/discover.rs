//! Seerr: the rows of the home page, and the page of one title with its request. That page is built
//! like the one of Jellyfin (`detail`): artwork, title, buttons, then what is known.

use super::detail::{collapse, hero_height};
use crate::{chrome, gpu::{glass, Glass}, images::Art, scroll::Axis, theme::*, widgets::*, Act, Cx};
use egui::{pos2, vec2, Context, Id, Order, Rect, Sense, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{
    seerr::{Availability, Details, Kind, Picture, Row, Season, Seasons, Title},
    Msg, Overlay, SeerrExtras, State,
};
use std::collections::BTreeSet;

pub(crate) fn kind_name(kind: Kind) -> &'static str {
    match kind {
        Kind::Movie => "Film",
        Kind::Tv => "Series",
    }
}

fn picture_of(path: &Option<String>, which: Picture) -> Option<Art> {
    path.clone().map(|path| Art::Seerr(path, which))
}

fn art(t: &Title) -> Option<Art> {
    picture_of(&t.poster, Picture::Poster)
}

fn subtitle(t: &Title) -> String {
    let mut parts = vec![kind_name(t.kind).to_owned()];
    parts.extend(t.year.map(|y| y.to_string()));
    parts.join(" \u{00b7} ")
}

fn card_of(ui: &Ui, cx: &mut Cx, at: egui::Pos2, width: f32, t: &Title, row: &str, id: Id) {
    let full = Rect::from_min_size(at, vec2(width, poster_height(width)));
    if !ui.is_rect_visible(full) {
        return;
    }
    let (tapped, k) = tap(ui, cx, full, id);
    let shape = scaled(Rect::from_min_size(at, vec2(width, width * 1.5)), k);
    picture(ui, cx, shape, art(t), 13.0);
    cx.mark(&format!("{row} {}", t.name), shape);
    if t.poster.is_none() {
        centred(ui.painter(), shape.center(), &t.name, LABEL, TEXT_2, width - 14.0);
    }
    if let Some(label) = t.availability.label() {
        chip(ui, shape.min + vec2(6.0, 6.0), label);
    }
    let y = at.y + width * 1.5 + 6.0;
    text(ui.painter(), pos2(at.x + 1.0, y), &t.name, LABEL, TEXT, width - 2.0, 1);
    text(ui.painter(), pos2(at.x + 1.0, y + 17.0), &subtitle(t), CAPTION, TEXT_3, width - 2.0, 1);
    if tapped {
        cx.send(Msg::Show(Overlay::Seerr { kind: t.kind, id: t.id }));
    }
}

/// Below everything of Jellyfin. Nothing at all without Seerr. Returns the y below.
pub(crate) fn rows(ui: &Ui, cx: &mut Cx, s: &State, mut y: f32, id: Id) -> f32 {
    if s.seerr.config.is_none() {
        return y;
    }
    let screen = ui.max_rect();
    let width = card_width(ui, false);
    let height = poster_height(width);
    for row in Row::ALL {
        let load = s.seerr.row(row);
        let titles = load.value.as_deref().unwrap_or_default();
        if load.is_loading() {
            y = row_placeholder(ui, y, false);
            continue;
        }
        if titles.is_empty() {
            continue;
        }
        let top = y + 36.0;
        let area = Rect::from_min_size(pos2(screen.left(), top), vec2(screen.width(), height));
        if ui.is_rect_visible(area.expand2(vec2(0.0, 40.0))) {
            text(ui.painter(), pos2(screen.left() + MARGIN, y), row.title(), HEADING, TEXT, screen.width() - 2.0 * MARGIN, 1);
            let row_id = id.with(("seerr", row));
            let step = width + POSTER_GAP;
            let x0 = screen.left() + MARGIN - cx.scroll.offset(row_id);
            for (i, t) in titles.iter().enumerate() {
                card_of(ui, cx, pos2(x0 + i as f32 * step, top), width, t, row.title(), row_id.with(i));
            }
            cx.scroll.region(row_id, Axis::X, area, titles.len() as f32 * step - POSTER_GAP + 2.0 * MARGIN);
        }
        y = top + height + 30.0;
    }
    // One line for all of them: they usually fail together.
    if let Some(e) = s.seerr.rows.iter().find_map(|r| r.error.as_ref()) {
        y = note(ui, y, &e.message);
    }
    y
}

/// A row of titles on a title's page; nothing if there are none. `mark` is what tests call it.
fn titles_row(ui: &Ui, cx: &mut Cx, y: f32, heading: &str, mark: &str, titles: Option<&Vec<Title>>, id: Id) -> f32 {
    let Some(titles) = titles.filter(|t| !t.is_empty()) else { return y };
    let screen = ui.max_rect();
    let width = card_width(ui, false);
    let height = poster_height(width);
    let top = y + 36.0;
    let area = Rect::from_min_size(pos2(screen.left(), top), vec2(screen.width(), height));
    if ui.is_rect_visible(area.expand2(vec2(0.0, 40.0))) {
        text(ui.painter(), pos2(screen.left() + MARGIN, y), heading, HEADING, TEXT, screen.width() - 2.0 * MARGIN, 1);
        cx.mark(heading, Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, 25.0)));
        let step = width + POSTER_GAP;
        let x0 = screen.left() + MARGIN - cx.scroll.offset(id);
        for (i, t) in titles.iter().enumerate() {
            card_of(ui, cx, pos2(x0 + i as f32 * step, top), width, t, mark, id.with(i));
        }
        cx.scroll.region(id, Axis::X, area, titles.len() as f32 * step - POSTER_GAP + 2.0 * MARGIN);
    }
    top + height + 22.0
}

/// `2026-03-01` as `1 Mar 2026`. Anything else stays as it is.
fn day(date: &str) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let mut parts = date.split('-').map(|p| p.parse::<usize>().ok());
    let (Some(Some(y)), Some(Some(m)), Some(Some(d))) = (parts.next(), parts.next(), parts.next()) else { return date.to_owned() };
    match m.checked_sub(1).and_then(|m| MONTHS.get(m)) {
        Some(month) => format!("{d} {month} {y}"),
        None => date.to_owned(),
    }
}

fn dollars(n: i64) -> String {
    let n = n as f64;
    match n {
        n if n >= 999.95e6 => format!("${:.1} billion", n / 1e9),
        n if n >= 999.5e3 => format!("${:.1} million", n / 1e6),
        n => format!("${:.0} thousand", (n / 1e3).max(1.0)),
    }
}

fn tenths(n: i64) -> String {
    format!("{}.{}", n / 10, n % 10)
}

/// The lines of the card "Details": those that there is something to say for.
fn facts_of(d: &Details) -> Vec<(&'static str, String)> {
    let a = &d.about;
    let film = d.title.kind == Kind::Movie;
    let mut out = Vec::new();
    let mut add = |name, value: Option<String>| out.extend(value.filter(|v| !v.is_empty()).map(|v| (name, v)));
    let all = |v: &[String]| Some(v.join(", "));
    add("Status", a.status.clone());
    add(if film { "Released" } else { "First aired" }, a.released.as_deref().map(day));
    add("Last aired", a.last_aired.as_deref().map(day));
    add("Next episode", a.next_episode.as_deref().map(day));
    add("Language", a.language.clone());
    add("Network", all(&a.networks));
    add("Studio", all(&a.studios));
    add("Budget", a.budget.map(dollars));
    add("Revenue", a.revenue.map(dollars));
    add("Keywords", all(&a.keywords));
    out
}

/// Lines of "name: value" on a pane.
fn fact_card(ui: &Ui, cx: &mut Cx, mut y: f32, heading: &str, lines: &[(&str, String)]) -> f32 {
    if lines.is_empty() {
        return y;
    }
    let screen = ui.max_rect();
    let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
    text(ui.painter(), pos2(left, y), heading, HEADING, TEXT, w, 1);
    cx.mark(heading, Rect::from_min_size(pos2(left, y), vec2(w, 25.0)));
    y += 36.0;
    const NAME: f32 = 104.0;
    let values: Vec<_> = lines.iter().map(|(_, v)| layout(ui.painter(), v, LABEL, TEXT, w - NAME - 28.0, 6)).collect();
    let height: f32 = values.iter().map(|g| g.size().y + 14.0).sum::<f32>() + 14.0;
    pane(ui, Rect::from_min_size(pos2(left, y), vec2(w, height)), 24.0);
    let mut at = y + 14.0;
    for ((name, _), value) in lines.iter().zip(values) {
        text(ui.painter(), pos2(left + 16.0, at), name, CAPTION, TEXT_3, NAME - 8.0, 1);
        let h = value.size().y;
        ui.painter().galley(pos2(left + NAME + 12.0, at), value, TEXT);
        at += h + 14.0;
    }
    y + height + 26.0
}

fn cast(ui: &Ui, cx: &mut Cx, y: f32, d: &Details, id: Id) -> f32 {
    let people = &d.about.cast;
    if people.is_empty() {
        return y;
    }
    let s = ui.max_rect();
    const W: f32 = 84.0;
    let area = Rect::from_min_size(pos2(s.left(), y + 36.0), vec2(s.width(), W + 42.0));
    if ui.is_rect_visible(area.expand(40.0)) {
        text(ui.painter(), pos2(s.left() + MARGIN, y), "Cast", HEADING, TEXT, 300.0, 1);
        cx.mark("Cast", Rect::from_min_size(pos2(s.left() + MARGIN, y), vec2(60.0, 25.0)));
        let x0 = s.left() + MARGIN - cx.scroll.offset(id);
        for (i, p) in people.iter().enumerate() {
            let c = pos2(x0 + i as f32 * (W + 10.0) + W / 2.0, area.top() + W / 2.0);
            let r = Rect::from_center_size(c, vec2(W - 8.0, W - 8.0));
            if !ui.is_rect_visible(r.expand(20.0)) {
                continue;
            }
            let photo = picture_of(&p.photo, Picture::Face);
            let known = photo.is_some();
            picture(ui, cx, r, photo, r.width() / 2.0);
            if !known {
                icon(ui.painter(), c, ph::USER, 28.0, TEXT_3, false);
            }
            cx.mark(&format!("cast {}", p.name), r);
            centred(ui.painter(), c + vec2(0.0, W / 2.0 + 9.0), &p.name, TAB, TEXT, W + 4.0);
            if let Some(role) = &p.role {
                centred(ui.painter(), c + vec2(0.0, W / 2.0 + 24.0), role, T(11.0, 14.0, Weight::Regular), TEXT_3, W + 4.0);
            }
        }
        cx.scroll.region(id, Axis::X, area, people.len() as f32 * (W + 10.0) - 10.0 + 2.0 * MARGIN);
    }
    area.bottom() + 22.0
}

/// Which seasons are switched on, and of which series.
#[derive(Default)]
pub struct Discover {
    of: Option<i64>,
    picked: BTreeSet<i64>,
    /// "Choose seasons" was tapped: bring them into view.
    jump: bool,
}

fn season_name(s: &Season) -> String {
    let name = match s.number {
        0 => "Specials".to_owned(),
        n => format!("Season {n}"),
    };
    format!("{name} ({} episode{})", s.episodes, if s.episodes == 1 { "" } else { "s" })
}

fn open_seasons(d: &Details) -> BTreeSet<i64> {
    d.seasons.iter().filter(|s| s.requestable()).map(|s| s.number).collect()
}

fn working(s: &State, kind: Kind, id: i64) -> bool {
    s.seerr.busy.contains(&(kind, id)) || s.seerr.details.get(&(kind, id)).is_some_and(|l| l.refreshing)
}

fn shown(s: &State, kind: Kind, id: i64) -> Option<&Title> {
    let details = s.seerr.details.get(&(kind, id)).and_then(|l| l.value.as_ref());
    // The row it was opened from has most of it already.
    details.map(|d| &d.title).or_else(|| s.seerr.title(kind, id))
}

/// The artwork at the top: the wide one, or else the poster.
fn top_art(s: &State, kind: Kind, id: i64) -> Option<Art> {
    let details = s.seerr.details.get(&(kind, id)).and_then(|l| l.value.as_ref());
    details.and_then(|d| picture_of(&d.about.backdrop, Picture::Backdrop)).or_else(|| shown(s, kind, id).and_then(art))
}

impl Discover {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn draw(&mut self, ui: &Ui, cx: &mut Cx, s: &State, kind: Kind, id: i64, top: f32, page: Id) -> f32 {
        let end = self.draw_page(ui, cx, s, kind, id, top, page);
        let screen = ui.max_rect();
        let t = collapse(screen, cx, cx.scroll.offset(page));
        if t > 0.0 {
            let height = cx.insets.top + chrome::HEADER;
            let full = Rect::from_min_size(screen.min, vec2(screen.width(), hero_height(screen)));
            collapsed_hero(ui, cx, full, height, top_art(s, kind, id).as_ref(), t);
            // Buttons that have scrolled under the band must not react.
            ui.interact(Rect::from_min_size(screen.min, vec2(screen.width(), height)), page.with("header"), Sense::click());
        }
        end
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_page(&mut self, ui: &Ui, cx: &mut Cx, s: &State, kind: Kind, id: i64, top: f32, page: Id) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let load = s.seerr.details.get(&(kind, id));
        let details = load.and_then(|l| l.value.as_ref());
        let Some(t) = shown(s, kind, id) else {
            return note(ui, top + cx.insets.top + 78.0, "This is no longer in the list.");
        };
        cx.wallpaper = art(t);
        let extras = s.seerr.extras.get(&(kind, id));

        // Artwork: moves slower than the page, grows when pulled.
        let hero_h = hero_height(screen);
        let off = cx.scroll.offset(page);
        if let Some(art) = top_art(s, kind, id) {
            let stretch = (-off).max(0.0);
            let y = if off > 0.0 { screen.top() - off * 0.55 } else { screen.top() };
            hero(ui, cx, Rect::from_min_size(pos2(screen.left() - stretch / 2.0, y), vec2(screen.width() + stretch, hero_h + stretch)), &art);
        }
        let mut y = top + hero_h - 86.0;
        y = text(ui.painter(), pos2(left, y), &t.name, TITLE, TEXT, w, 3).bottom() + 6.0;
        y = self.summary(ui, cx, t, details, extras, y);

        let error = load.and_then(|l| l.error.as_ref()).filter(|_| load.is_some_and(|l| !l.refreshing));
        if let Some(e) = error {
            y = text(ui.painter(), pos2(left, y), &e.message, LABEL, DANGER, w, 3).bottom() + 6.0;
            let hint = if e.detail.is_empty() { "Check Seerr in Settings." } else { &e.detail };
            y = text(ui.painter(), pos2(left, y), hint, CAPTION, TEXT_2, w, 5).bottom() + 14.0;
            let r = Rect::from_min_size(pos2(left, y), vec2(w, 48.0));
            if button(ui, cx, r, "Try again", None, Tone::Clear, page.with("again")) {
                cx.send(Msg::LoadSeerr { kind, id });
            }
            return r.bottom() + 30.0;
        }
        let Some(d) = details else {
            y = overview(ui, cx, &t.overview, y, page);
            spinner(ui, pos2(screen.center().x, y + 30.0), cx.time);
            return y + 80.0;
        };
        if self.of != Some(id) {
            self.of = Some(id);
            self.picked.clear();
        }
        y = self.buttons(ui, cx, s, d, y, page);

        if let Some(tagline) = &d.about.tagline {
            y = text(ui.painter(), pos2(left, y), tagline, BODY_SEMI, TEXT, w, 3).bottom() + 6.0;
        }
        y = overview(ui, cx, &t.overview, y, page);
        if !d.genres.is_empty() {
            y = text(ui.painter(), pos2(left, y), &d.genres.join(", "), CAPTION, TEXT_3, w, 2).bottom() + 10.0;
        }
        for (label, names) in [("Director", &d.about.directors), ("Created by", &d.about.creators), ("Writers", &d.about.writers)] {
            if !names.is_empty() {
                let line = format!("{label}: {}", names.join(", "));
                let r = text(ui.painter(), pos2(left, y), &line, LABEL, TEXT_2, w, 3);
                cx.mark(&line, r);
                y = r.bottom() + 4.0;
            }
        }
        y += 18.0;

        if kind == Kind::Tv {
            if std::mem::take(&mut self.jump) {
                cx.scroll.nudge(cx.page, y - screen.top() - cx.insets.top - chrome::HEADER - 8.0);
                ui.ctx().request_repaint();
            }
            y = self.seasons(ui, cx, d, y);
        }
        y = cast(ui, cx, y, d, page.with("cast"));
        if let Some(c) = extras.and_then(|x| x.collection.value.as_ref()) {
            y = titles_row(ui, cx, y, &c.name, "Collection", Some(&c.parts), page.with("collection"));
        }
        y = fact_card(ui, cx, y, "Details", &facts_of(d));
        let recommended = extras.and_then(|x| x.recommended.value.as_ref());
        y = titles_row(ui, cx, y, "Recommendations", "Recommended", recommended, page.with("recommended"));
        let similar = extras.and_then(|x| x.similar.value.as_ref());
        titles_row(ui, cx, y, "Similar", "Similar", similar, page.with("similar"))
    }

    /// Kind, year, length, scores and how much of it is there.
    fn summary(&self, ui: &Ui, cx: &mut Cx, t: &Title, d: Option<&Details>, extras: Option<&SeerrExtras>, mut y: f32) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let mut facts = subtitle(t);
        if let Some(m) = d.and_then(|d| d.minutes) {
            facts += &match m {
                60.. => format!(" \u{00b7} {} h {} min", m / 60, m % 60),
                _ => format!(" \u{00b7} {m} min"),
            };
        }
        let mut x = text(ui.painter(), pos2(left, y), &facts, LABEL, TEXT_2, w, 1).right() + 10.0;
        if let Some(score) = d.and_then(|d| d.about.score) {
            icon(ui.painter(), pos2(x + 6.0, y + 9.0), ph::STAR, 13.0, GOLD, true);
            let r = text(ui.painter(), pos2(x + 16.0, y), &tenths(score), LABEL, GOLD, 60.0, 1);
            cx.mark(&format!("TMDB {}", tenths(score)), r);
            x = r.right() + 10.0;
        }
        if let Some(c) = d.and_then(|d| d.about.certification.as_ref()) {
            if x < screen.right() - MARGIN - 50.0 {
                cx.mark(&format!("rated {c}"), Rect::from_min_size(pos2(x, y), vec2(30.0, 19.0)));
                chip(ui, pos2(x, y), c);
            }
        }
        y += 28.0;
        let ratings = extras.and_then(|x| x.ratings.value.as_ref());
        let others: Vec<String> = ratings
            .map(|r| {
                let imdb = r.imdb.map(|n| format!("IMDb {}", tenths(n)));
                let critics = r.critics.map(|n| format!("Rotten Tomatoes {n}%"));
                let audience = r.audience.map(|n| format!("Audience {n}%"));
                imdb.into_iter().chain(critics).chain(audience).collect()
            })
            .unwrap_or_default();
        if !others.is_empty() {
            let mut x = left;
            for label in &others {
                cx.mark(label, Rect::from_min_size(pos2(x, y), vec2(60.0, 19.0)));
                x = chip(ui, pos2(x, y), label);
            }
            y += 30.0;
        }
        if let Some(label) = t.availability.label() {
            let r = text(ui.painter(), pos2(left, y), label, BODY_SEMI, LIT, w, 1);
            cx.mark(label, r);
            y = r.bottom() + 8.0;
        }
        y + 4.0
    }

    /// A film is requested here; a series leads to its seasons. Beside either, the trailer.
    fn buttons(&mut self, ui: &Ui, cx: &mut Cx, s: &State, d: &Details, mut y: f32, page: Id) -> f32 {
        let left = ui.max_rect().left() + MARGIN;
        let (kind, id) = (d.title.kind, d.title.id);
        let mut x = left;
        match kind {
            Kind::Movie => {
                let r = Rect::from_min_size(pos2(x, y), vec2(150.0, 48.0));
                if working(s, kind, id) {
                    waiting(ui, r, cx.time);
                    x = r.right() + 10.0;
                } else if d.requestable() {
                    if button(ui, cx, r, "Request", Some((ph::PLUS, false)), Tone::Accent, Id::unique("seerr-request")) {
                        cx.send(Msg::RequestSeerr { kind, id, seasons: Seasons::All });
                    }
                    x = r.right() + 10.0;
                }
            }
            Kind::Tv => {
                if d.pick_seasons && d.requestable() {
                    let label = "Choose seasons";
                    let r = Rect::from_min_size(pos2(x, y), vec2(button_width(ui, label, true), 48.0));
                    if button(ui, cx, r, label, Some((ph::PLUS, false)), Tone::Accent, page.with("choose")) {
                        self.jump = true;
                        ui.ctx().request_repaint();
                    }
                    x = r.right() + 10.0;
                }
            }
        }
        if let Some(url) = &d.about.trailer {
            let r = Rect::from_min_size(pos2(x, y), vec2(button_width(ui, "Trailer", true), 48.0));
            if button(ui, cx, r, "Trailer", Some((ph::PLAY, true)), Tone::Clear, page.with("trailer")) {
                cx.acts.push(Act::OpenUrl(url.clone()));
            }
            x = r.right() + 10.0;
        }
        if x > left {
            y += 62.0;
        }
        y
    }

    fn seasons(&mut self, ui: &Ui, cx: &mut Cx, d: &Details, mut y: f32) -> f32 {
        if d.seasons.is_empty() {
            return y;
        }
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let open = open_seasons(d);
        self.picked.retain(|n| open.contains(n));
        let pick = d.pick_seasons && !open.is_empty();
        text(ui.painter(), pos2(left, y), "Seasons", HEADING, TEXT, w, 1);
        y += 32.0;
        let hint = match (open.is_empty(), d.pick_seasons) {
            (true, _) => "Nothing left to request.",
            (false, true) => "Choose the seasons to request.",
            (false, false) => "Seerr requests all seasons together.",
        };
        y = text(ui.painter(), pos2(left, y), hint, CAPTION, TEXT_2, w, 2).bottom() + 6.0;
        if pick && open.len() > 1 {
            let r = Rect::from_min_size(pos2(left, y), vec2(w, SWITCH_ROW));
            let all = self.picked == open;
            if switch(ui, cx, r, "All seasons", all, cx.page.with("all")) {
                self.picked = if all { BTreeSet::new() } else { open.clone() };
            }
            y = r.bottom();
        }
        for season in &d.seasons {
            let r = Rect::from_min_size(pos2(left, y), vec2(w, SWITCH_ROW));
            let name = season_name(season);
            if pick && season.requestable() {
                let on = self.picked.contains(&season.number);
                if switch(ui, cx, r, &name, on, cx.page.with(season.number)) && !self.picked.remove(&season.number) {
                    self.picked.insert(season.number);
                }
            } else {
                text(ui.painter(), pos2(left, y + 13.0), &name, BODY, TEXT_2, w - 140.0, 1);
                let state = season.availability.label().unwrap_or(if season.availability == Availability::Missing { "Not requested" } else { "" });
                let g = layout(ui.painter(), state, LABEL, TEXT_3, 135.0, 1);
                ui.painter().galley(pos2(r.right() - g.size().x, y + 14.0), g, TEXT_3);
            }
            y = r.bottom();
        }
        y + 26.0
    }

    /// The title once the artwork is gone, and for a series the request of the chosen seasons,
    /// which floats at the bottom so that it is there wherever one is in a long list.
    pub(crate) fn draw_chrome(&mut self, ctx: &Context, cx: &mut Cx, s: &State, kind: Kind, id: i64, page: Id) {
        let Some(t) = shown(s, kind, id) else { return };
        let alpha = collapse(ctx.content_rect(), cx, cx.scroll.offset(page));
        chrome::title_capsule(ctx, cx, &t.name, alpha);
        let details = s.seerr.details.get(&(kind, id)).and_then(|l| l.value.as_ref());
        let Some(d) = details.filter(|d| kind == Kind::Tv && self.of == Some(id) && d.requestable()) else { return };
        let (seasons, label) = match self.picked.len() {
            _ if !d.pick_seasons => (Seasons::All, "Request all seasons".to_owned()),
            0 => return,
            n => (Seasons::Only(self.picked.iter().copied().collect()), format!("Request {n} season{}", if n == 1 { "" } else { "s" })),
        };
        let screen = ctx.content_rect();
        let width = (screen.width() - 2.0 * MARGIN).min(420.0);
        let rect = Rect::from_center_size(pos2(screen.center().x, screen.bottom() - cx.insets.bottom.max(8.0) - 36.0), vec2(width, 52.0));
        let busy = working(s, kind, id);
        chrome::float(ctx, "seerr-request-bar", rect, Order::Foreground, |ui| {
            // Solid enough to read over the list behind it.
            glass(ui.painter(), rect, Glass { radius: 26.0, ..Glass::SHEET });
            if busy {
                waiting(ui, rect, cx.time);
            } else if button(ui, cx, rect, &label, None, Tone::Accent, Id::unique("seerr-request")) {
                cx.send(Msg::RequestSeerr { kind, id, seasons });
            }
        });
    }
}

/// Four lines until it is tapped.
fn overview(ui: &Ui, cx: &mut Cx, overview: &str, y: f32, id: Id) -> f32 {
    if overview.is_empty() {
        return y;
    }
    let screen = ui.max_rect();
    let rows = if cx.view().expanded { 60 } else { 4 };
    let r = text(ui.painter(), pos2(screen.left() + MARGIN, y), overview, BODY, TEXT_2, screen.width() - 2.0 * MARGIN, rows);
    if tap(ui, cx, r, id.with("overview")).0 {
        let v = cx.view();
        v.expanded = !v.expanded;
        ui.ctx().request_repaint();
    }
    r.bottom() + 10.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_and_money_read_well() {
        assert_eq!(day("2026-03-01"), "1 Mar 2026");
        assert_eq!(day("2026-13-01"), "2026-13-01");
        assert_eq!(dollars(5_000_000), "$5.0 million");
        assert_eq!(dollars(1_450_000_000), "$1.4 billion");
        assert_eq!(dollars(20_000), "$20 thousand");
        assert_eq!(tenths(78), "7.8");
    }
}
