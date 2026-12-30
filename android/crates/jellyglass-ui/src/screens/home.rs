use super::library::UNNAMED;
use crate::{theme::*, widgets::*, Cx};
use egui::{pos2, vec2, Id, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{core::models::Item, Connection, Msg, PageKey, State};

const PULL: f32 = 70.0;

pub(crate) fn draw(ui: &Ui, cx: &mut Cx, s: &State, top: f32, id: Id) -> f32 {
    let screen = ui.max_rect();
    let name = s.account.as_ref().map(|a| a.user_name.as_str()).unwrap_or_default();
    let mut y = top + cx.insets.top + 14.0;
    text(ui.painter(), pos2(screen.left() + MARGIN, y), "Welcome back", LABEL, TEXT_2, 260.0, 1);
    text(ui.painter(), pos2(screen.left() + MARGIN, y + 17.0), name, LARGE_TITLE, TEXT, screen.width() - 2.0 * MARGIN, 1);
    y += 74.0;
    pull_to_refresh(ui, cx, id);
    y = offline_note(ui, cx, s, y);

    let page = s.page(&PageKey::Home);
    let Some(home) = s.home() else {
        if let Some(e) = page.and_then(|p| p.error.as_ref()) {
            return failure(ui, cx, y, &e.message);
        }
        for landscape in [true, false, false] {
            y = row_placeholder(ui, y, landscape);
        }
        return y;
    };
    cx.wallpaper = home.resume.iter().chain(&home.next_up).chain(home.latest.iter().flat_map(|l| &l.1)).find_map(|i| i.poster()).map(Into::into);
    if !home.resume.is_empty() {
        y = row(ui, cx, y, "Continue watching", &home.resume, true, id.with("resume"));
    }
    if !home.next_up.is_empty() {
        y = row(ui, cx, y, "Next up", &home.next_up, true, id.with("next"));
    }
    if home.libraries.is_empty() {
        y = note(ui, y, "This account can't see any film or series libraries.");
    } else {
        y = libraries(ui, cx, y, &home.libraries, id.with("libraries"));
    }
    for (library, items) in home.latest.iter().filter(|l| !l.1.is_empty()) {
        let name = home.libraries.iter().find(|l| l.id == *library).map_or(UNNAMED, |l| l.name.as_str());
        y = row(ui, cx, y, &format!("Latest in {name}"), items, false, id.with(library));
    }
    // While the server is away the note above says enough.
    if let Some(e) = page.and_then(|p| p.error.as_ref()).filter(|_| s.connection != Connection::Offline) {
        y = failure(ui, cx, y, &e.message);
    }
    y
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
    let r = scaled(r, k);
    ui.painter().rect_filled(r, 15.0, FILL);
    icon(ui.painter(), pos2(r.left() + 22.0, r.center().y), ph::CLOUD_SLASH, 18.0, GOLD, false);
    let label = "Can't reach the server. Showing saved pages.";
    let g = layout(ui.painter(), label, LABEL, TEXT, r.width() - 84.0, 1);
    ui.painter().galley(pos2(r.left() + 42.0, r.center().y - g.size().y / 2.0), g, TEXT);
    let c = pos2(r.right() - 22.0, r.center().y);
    if s.current_page().and_then(|p| s.page(&p)).is_some_and(|p| p.refreshing) {
        spinner(ui, c, cx.time);
    } else {
        icon(ui.painter(), c, ph::ARROW_CLOCKWISE, 17.0, TEXT_2, false);
    }
    if tapped {
        cx.send(Msg::Refresh);
    }
    y + 62.0
}

fn libraries(ui: &Ui, cx: &mut Cx, y: f32, all: &[Item], id: Id) -> f32 {
    let s = ui.max_rect();
    let size = vec2(168.0, 94.0);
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

