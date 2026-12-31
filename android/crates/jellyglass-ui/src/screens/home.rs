use super::{hero, library::UNNAMED};
use crate::{chrome, theme::*, widgets::*, Cx};
use egui::{pos2, vec2, Id, Rect, Ui, UiBuilder};
use egui_phosphor::regular as ph;
use jellyglass_app::{core::models::Item, Connection, Msg, PageKey, State};

const PULL: f32 = 70.0;
/// Below the last card of a row, on top of what `row` leaves.
const BREATH: f32 = 8.0;

pub(crate) fn draw(ui: &mut Ui, cx: &mut Cx, s: &State, top: f32, id: Id) -> f32 {
    let screen = ui.max_rect();
    // Content starts clear of the camera, but scrolls to the edge of the screen.
    let extra = if screen.size().min_elem() >= WIDE { 12.0 } else { 0.0 };
    let inner = Rect::from_min_max(pos2(screen.left() + cx.insets.left + extra, screen.top()), pos2(screen.right() - cx.insets.right - extra, screen.bottom()));
    let ui = &ui.new_child(UiBuilder::new().max_rect(inner));

    let name = s.account.as_ref().map(|a| a.user_name.as_str()).unwrap_or_default();
    let (left, width) = (inner.left() + MARGIN, inner.width() - 2.0 * MARGIN);
    let mut y = top + cx.insets.top;
    if screen.height() < 500.0 {
        text(ui.painter(), pos2(left, y + 9.0), &format!("Welcome back, {name}"), LABEL, TEXT_2, width, 1);
        y += 35.0;
    } else {
        text(ui.painter(), pos2(left, y + 12.0), "Welcome back", LABEL, TEXT_2, width, 1);
        text(ui.painter(), pos2(left, y + 29.0), name, TITLE, TEXT, width, 1);
        y += 72.0;
    }
    pull_to_refresh(ui, cx, id);
    let above = y - top;
    y = offline_note(ui, cx, s, y);
    let size = hero::size(inner.width(), screen.height() - above - cx.insets.bottom - chrome::BAR_SPACE);

    let page = s.page(&PageKey::Home);
    let Some(home) = s.home() else {
        if let Some(e) = page.and_then(|p| p.error.as_ref()) {
            return failure(ui, cx, y, &e.message);
        }
        y = hero::placeholder(ui, y, size) + 14.0;
        for landscape in [true, false] {
            y = row_placeholder(ui, y, landscape);
        }
        return y;
    };
    let slides = hero::pick(home);
    if !slides.is_empty() {
        y = hero::draw(ui, cx, s, &slides, y, size, id.with("hero")) + 14.0;
    } else if let Some(l) = home.libraries.first() {
        cx.wallpaper = l.wide().map(Into::into);
        y = note(ui, y, "Nothing to continue yet. Pick a library to start.");
    }
    if !home.resume.is_empty() {
        y = row(ui, cx, y, "Continue watching", &home.resume, true, id.with("resume")) + BREATH;
    }
    // The server also counts episodes that were begun.
    let next: Vec<&Item> = home.next_up.iter().filter(|n| !home.resume.iter().any(|r| r.id == n.id)).collect();
    if !next.is_empty() {
        y = row(ui, cx, y, "Next up", &next, true, id.with("next")) + BREATH;
    }
    if home.libraries.is_empty() {
        y = note(ui, y, "This account can't see any film or series libraries.");
    } else {
        y = libraries(ui, cx, y, &home.libraries, id.with("libraries")) + BREATH;
    }
    for (library, items) in home.latest.iter().filter(|l| !l.1.is_empty()) {
        let known = home.libraries.iter().find(|l| l.id == *library);
        let name = known.map_or(UNNAMED, |l| l.name.as_str());
        if let Some(l) = known.filter(|_| ui.is_rect_visible(Rect::from_min_size(pos2(left, y - 10.0), vec2(width, 44.0)))) {
            let at = pos2(left + width - link_width(ui, "See all") / 2.0, y + 13.0);
            if link(ui, cx, at, "See all", Tone::Clear, id.with(("all", library))) {
                cx.open(l);
            }
        }
        y = row(ui, cx, y, &format!("Latest in {name}"), items, false, id.with(library)) + BREATH;
    }
    // While the server is away the note above says enough.
    if let Some(e) = page.and_then(|p| p.error.as_ref()).filter(|_| s.connection != Connection::Offline) {
        y = failure(ui, cx, y, &e.message);
    }
    super::discover::rows(ui, cx, s, y, id)
}

/// The spinner lives in the gap that the pull opens.
pub(crate) fn pull_to_refresh(ui: &Ui, cx: &mut Cx, id: Id) {
    let pulled = -cx.scroll.offset(id);
    if cx.scroll.pulled_down(id, PULL) {
        cx.send(Msg::Refresh);
    }
    if pulled > 24.0 {
        spinner(ui, pos2(ui.max_rect().center().x, cx.insets.top + 10.0 + pulled * 0.4), cx.time);
    }
}

/// Says that what follows comes from this phone. Returns the y below.
pub(crate) fn offline_note(ui: &Ui, cx: &mut Cx, s: &State, y: f32) -> f32 {
    if s.connection != Connection::Offline {
        return y;
    }
    let screen = ui.max_rect();
    let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, 46.0));
    let (tapped, k) = tap(ui, cx, r, cx.page.with("offline"));
    cx.mark("Offline", r);
    let p = &over(ui);
    control(p, r, k, Tone::Clear);
    icon(p, pos2(r.left() + 22.0, r.center().y), ph::CLOUD_SLASH, 18.0, GOLD, false);
    let label = "Offline. Showing saved pages.";
    let g = layout(p, label, LABEL, TEXT, r.width() - 84.0, 1);
    p.galley(pos2(r.left() + 42.0, r.center().y - g.size().y / 2.0), g, TEXT);
    let c = pos2(r.right() - 22.0, r.center().y);
    if s.current_page().and_then(|p| s.page(&p)).is_some_and(|p| p.refreshing) {
        spinner(ui, c, cx.time);
    } else {
        icon(p, c, ph::ARROW_CLOCKWISE, 17.0, TEXT_2, false);
    }
    if tapped {
        cx.send(Msg::Refresh);
    }
    y + 62.0
}

fn libraries(ui: &Ui, cx: &mut Cx, y: f32, all: &[Item], id: Id) -> f32 {
    let s = ui.max_rect();
    // A few share the width; many scroll.
    let n = all.len() as f32;
    let shared = (s.width() - 2.0 * MARGIN - (n - 1.0) * POSTER_GAP) / n;
    let width = if shared >= 150.0 { shared.min(card_width(ui, true)) } else { 168.0 };
    let size = vec2(width, width * 0.5625);
    let area = Rect::from_min_size(pos2(s.left(), y + 36.0), vec2(s.width(), size.y + 26.0));
    if ui.is_rect_visible(area.expand2(vec2(0.0, 40.0))) {
        text(ui.painter(), pos2(s.left() + MARGIN, y), "Libraries", HEADING, TEXT, 300.0, 1);
        let step = size.x + POSTER_GAP;
        let x0 = s.left() + MARGIN - cx.scroll.offset(id);
        for (i, library) in all.iter().enumerate() {
            let r = Rect::from_min_size(pos2(x0 + i as f32 * step, area.top()), size);
            if !ui.is_rect_visible(r) {
                continue;
            }
            let (tapped, k) = tap(ui, cx, r, id.with(i));
            cx.mark(&format!("library {}", library.name), r);
            picture(ui, cx, scaled(r, k), library.wide(), 16.0);
            // Jellyfin's own library artwork already has the name in it, so ours goes below.
            text(ui.painter(), r.left_bottom() + vec2(2.0, 6.0), &library.name, LABEL, TEXT, size.x - 4.0, 1);
            if tapped {
                cx.open(library);
            }
        }
        cx.scroll.region(id, crate::scroll::Axis::X, area, all.len() as f32 * step - POSTER_GAP + 2.0 * MARGIN);
    }
    area.bottom() + 22.0
}

