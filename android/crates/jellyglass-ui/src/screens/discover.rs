//! Seerr: the rows of the home page, and the page of one title with its request.

use crate::{images::Art, scroll::Axis, theme::*, widgets::*, Cx};
use egui::{pos2, vec2, Id, Rect, Ui};
use jellyglass_app::{
    seerr::{Availability, Details, Kind, Row, Season, Seasons, Title},
    Msg, Overlay, State,
};
use std::collections::BTreeSet;

pub(crate) fn kind_name(kind: Kind) -> &'static str {
    match kind {
        Kind::Movie => "Film",
        Kind::Tv => "Series",
    }
}

fn art(t: &Title) -> Option<Art> {
    t.poster.clone().map(Art::Seerr)
}

fn subtitle(t: &Title) -> String {
    let mut parts = vec![kind_name(t.kind).to_owned()];
    parts.extend(t.year.map(|y| y.to_string()));
    parts.join(" \u{00b7} ")
}

fn card_of(ui: &Ui, cx: &mut Cx, at: egui::Pos2, width: f32, t: &Title, row: Row, id: Id) {
    let full = Rect::from_min_size(at, vec2(width, poster_height(width)));
    if !ui.is_rect_visible(full) {
        return;
    }
    let (tapped, k) = tap(ui, cx, full, id);
    let shape = scaled(Rect::from_min_size(at, vec2(width, width * 1.5)), k);
    picture(ui, cx, shape, art(t), 13.0);
    cx.mark(&format!("{} {}", row.title(), t.name), shape);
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
                card_of(ui, cx, pos2(x0 + i as f32 * step, top), width, t, row, row_id.with(i));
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

/// Which seasons are switched on, and of which series.
#[derive(Default)]
pub struct Discover {
    of: Option<i64>,
    picked: BTreeSet<i64>,
}

fn season_name(s: &Season) -> String {
    let name = match s.number {
        0 => "Specials".to_owned(),
        n => format!("Season {n}"),
    };
    format!("{name} ({} episode{})", s.episodes, if s.episodes == 1 { "" } else { "s" })
}

impl Discover {
    pub(crate) fn draw(&mut self, ui: &Ui, cx: &mut Cx, s: &State, kind: Kind, id: i64, top: f32) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let mut y = top + cx.insets.top + 78.0;
        let load = s.seerr.details.get(&(kind, id));
        let details = load.and_then(|l| l.value.as_ref());
        // The row it was opened from has most of it already.
        let Some(t) = details.map(|d| &d.title).or_else(|| s.seerr.title(kind, id)) else {
            return note(ui, y, "This is no longer in the list.");
        };
        cx.wallpaper = art(t);
        picture(ui, cx, Rect::from_min_size(pos2(left, y), vec2(104.0, 156.0)), art(t), 13.0);
        let (tx, tw) = (left + 120.0, w - 120.0);
        let mut ty = text(ui.painter(), pos2(tx, y), &t.name, HEADING, TEXT, tw, 3).bottom() + 2.0;
        let mut facts = subtitle(t);
        if let Some(m) = details.and_then(|d| d.minutes) {
            facts += &format!(" \u{00b7} {m} min");
        }
        ty = text(ui.painter(), pos2(tx, ty), &facts, LABEL, TEXT_2, tw, 1).bottom() + 4.0;
        if let Some(d) = details.filter(|d| !d.genres.is_empty()) {
            ty = text(ui.painter(), pos2(tx, ty), &d.genres.join(", "), CAPTION, TEXT_3, tw, 2).bottom() + 6.0;
        }
        if let Some(label) = t.availability.label() {
            text(ui.painter(), pos2(tx, ty), label, BODY_SEMI, LIT, tw, 1);
            cx.mark(label, Rect::from_min_size(pos2(tx, ty), vec2(tw, 20.0)));
        }
        y += 176.0;
        if !t.overview.is_empty() {
            y = text(ui.painter(), pos2(left, y), &t.overview, BODY, TEXT_2, w, 8).bottom() + 20.0;
        }

        let error = load.and_then(|l| l.error.as_ref()).filter(|_| load.is_some_and(|l| !l.refreshing));
        if let Some(e) = error {
            y = text(ui.painter(), pos2(left, y), &e.message, LABEL, DANGER, w, 3).bottom() + 6.0;
            let hint = if e.detail.is_empty() { "Check Seerr in Settings." } else { &e.detail };
            y = text(ui.painter(), pos2(left, y), hint, CAPTION, TEXT_2, w, 5).bottom() + 14.0;
            let r = Rect::from_min_size(pos2(left, y), vec2(w, 48.0));
            if button(ui, cx, r, "Try again", None, Tone::Clear, cx.page.with("again")) {
                cx.send(Msg::LoadSeerr { kind, id });
            }
            return r.bottom() + 30.0;
        }
        let Some(d) = details else {
            spinner(ui, pos2(screen.center().x, y + 30.0), cx.time);
            return y + 80.0;
        };
        let working = s.seerr.busy.contains(&(kind, id)) || load.is_some_and(|l| l.refreshing);
        if self.of != Some(id) {
            self.of = Some(id);
            self.picked.clear();
        }
        match kind {
            Kind::Movie => self.request(ui, cx, d, y, working, Some((Seasons::All, "Request".to_owned()))),
            Kind::Tv => self.seasons(ui, cx, d, y, working),
        }
    }

    fn seasons(&mut self, ui: &Ui, cx: &mut Cx, d: &Details, mut y: f32, working: bool) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let open: BTreeSet<i64> = d.seasons.iter().filter(|s| s.requestable()).map(|s| s.number).collect();
        self.picked.retain(|n| open.contains(n));
        let pick = d.pick_seasons && !open.is_empty();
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
        let ask = if !d.pick_seasons {
            Some((Seasons::All, "Request all seasons".to_owned()))
        } else if self.picked.is_empty() {
            None
        } else {
            let n = self.picked.len();
            Some((Seasons::Only(self.picked.iter().copied().collect()), format!("Request {n} season{}", if n == 1 { "" } else { "s" })))
        };
        self.request(ui, cx, d, y + 6.0, working, ask)
    }

    /// The button, if there is something to ask for. `ask` is `None` while no season is chosen.
    fn request(&self, ui: &Ui, cx: &mut Cx, d: &Details, mut y: f32, working: bool, ask: Option<(Seasons, String)>) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        y += 10.0;
        let r = Rect::from_min_size(pos2(left, y), vec2(w, 52.0));
        if working {
            waiting(ui, r, cx.time);
        } else if !d.requestable() {
            return note(ui, y, "Nothing left to request.");
        } else if let Some((seasons, label)) = ask {
            if button(ui, cx, r, &label, None, Tone::Accent, Id::unique("seerr-request")) {
                cx.send(Msg::RequestSeerr { kind: d.title.kind, id: d.title.id, seasons });
            }
        } else {
            return note(ui, y, "Choose the seasons to request.");
        }
        r.bottom() + 30.0
    }
}
