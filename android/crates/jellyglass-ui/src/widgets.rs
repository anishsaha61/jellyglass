//! Building blocks shared by the screens.

use crate::{
    images::{cover_uv, fade, Art},
    scroll::Axis,
    theme::*,
    Act, Cx, Keyboard,
};
use egui::{epaint::RectShape, pos2, vec2, Color32, CornerRadius, Id, Key, Mesh, Pos2, Rect, Sense, Shape, Stroke, StrokeKind, TextEdit, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{
    core::models::{Item, Kind},
    Msg, PlayFrom,
};

pub const POSTER_GAP: f32 = 12.0;

/// Make `rect` tappable. Returns (tapped, scale while pressed).
pub fn tap(ui: &Ui, cx: &Cx, rect: Rect, id: Id) -> (bool, f32) {
    let r = ui.interact(rect, id, Sense::click());
    let down = r.is_pointer_button_down_on() && !cx.scroll.is_dragging();
    let press = ui.ctx().animate_bool_with_time(id, down, 0.12);
    (r.clicked() && cx.scroll.allows_tap(), 1.0 - 0.035 * press)
}

/// A picture cropped to `rect` with rounded corners, or a quiet placeholder until it arrives.
pub fn picture(ui: &Ui, cx: &mut Cx, rect: Rect, image: Option<impl Into<Art>>, radius: f32) {
    let p = ui.painter();
    let pic = image.and_then(|i| cx.images.get(&i.into(), rect.width() * cx.ppp));
    if pic.as_ref().is_none_or(|p| p.alpha < 1.0) {
        p.rect_filled(rect, radius, FILL);
    }
    if let Some(pic) = pic {
        p.add(RectShape::filled(rect, radius, fade(pic.alpha)).with_texture(pic.texture, cover_uv(pic.size, rect.size())));
    }
}

/// The artwork at the top of a detail page: melts into the wallpaper instead of ending.
pub fn hero(ui: &Ui, cx: &mut Cx, rect: Rect, image: &Art) {
    let Some(pic) = cx.images.get(image, rect.width().max(rect.height() * 0.9) * cx.ppp) else { return };
    let uv = cover_uv(pic.size, rect.size());
    let mut mesh = Mesh::with_texture(pic.texture);
    // Eased alpha, so there is no visible line where the fade begins.
    const STEPS: u32 = 14;
    for i in 0..=STEPS {
        let t = i as f32 / STEPS as f32;
        let k = ((1.0 - t) / 0.62).clamp(0.0, 1.0);
        let color = fade(pic.alpha * k * k * (3.0 - 2.0 * k));
        for x in [0.0, 1.0] {
            mesh.vertices.push(egui::epaint::Vertex { pos: rect.lerp_inside(vec2(x, t)), uv: uv.lerp_inside(vec2(x, t)), color });
        }
        if i > 0 {
            let n = i * 2;
            mesh.add_triangle(n - 2, n - 1, n);
            mesh.add_triangle(n - 1, n, n + 1);
        }
    }
    ui.painter().add(Shape::mesh(mesh));
}

/// What remains of the artwork once a detail page has scrolled: a dim band behind the header
/// controls, over the content, so that nothing readable ends up under them.
pub fn collapsed_hero(ui: &Ui, cx: &mut Cx, full: Rect, height: f32, image: Option<&Art>, alpha: f32) {
    const FADE: f32 = 26.0;
    let pic = image.and_then(|i| cx.images.get(i, full.width().max(full.height() * 0.9) * cx.ppp));
    let ink = |k: f32, a: f32| {
        let v = (k * a * 255.0) as u8;
        Color32::from_rgba_premultiplied(v, v, v, (a * 255.0) as u8)
    };
    let band = |mesh: &mut Mesh, uv: Rect, k: f32| {
        for (y, a) in [(0.0, 1.0), (height, 1.0), (height + FADE * 0.5, 0.55), (height + FADE, 0.0)] {
            for x in [0.0, 1.0] {
                let pos = full.min + vec2(full.width() * x, y);
                // A slice from the middle of the picture, where the subject usually is.
                let v = 0.25 + y / full.height();
                mesh.vertices.push(egui::epaint::Vertex { pos, uv: uv.lerp_inside(vec2(x, v)), color: ink(k, a * alpha) });
            }
        }
        for n in [0, 2, 4] {
            mesh.add_triangle(n, n + 1, n + 2);
            mesh.add_triangle(n + 1, n + 2, n + 3);
        }
    };
    match pic {
        Some(pic) => {
            let mut mesh = Mesh::with_texture(pic.texture);
            band(&mut mesh, cover_uv(pic.size, full.size()), 0.55);
            ui.painter().add(Shape::mesh(mesh));
        }
        None => {
            let mut mesh = Mesh::default();
            band(&mut mesh, Rect::from_min_size(egui::epaint::WHITE_UV, egui::Vec2::ZERO), 0.06);
            ui.painter().add(Shape::mesh(mesh));
        }
    }
}

pub fn progress_bar(ui: &Ui, rect: Rect, progress: f32) {
    let p = ui.painter();
    p.rect_filled(rect, 2.0, Color32::from_white_alpha(70));
    if progress <= 0.0 {
        return;
    }
    let mut done = rect;
    done.set_width((rect.width() * progress).max(rect.height()));
    p.rect_filled(done, 2.0, ACCENT);
}

/// Watched tick or number of unwatched episodes, top right of a poster.
fn watched_badge(ui: &Ui, rect: Rect, item: &Item) {
    let p = ui.painter();
    let c = rect.right_top() + vec2(-15.0, 15.0);
    let back = Color32::from_black_alpha(150);
    if item.user_data.played {
        p.circle_filled(c, 9.5, back);
        icon(p, c, ph::CHECK, 12.0, TEXT, false);
    } else if let Some(n) = item.user_data.unplayed_item_count.filter(|n| *n > 0) {
        let g = layout(p, &n.min(999).to_string(), TAB, TEXT, 60.0, 1);
        let r = Rect::from_min_size(rect.right_top() + vec2(-g.size().x - 19.0, 6.0), vec2(g.size().x + 12.0, 18.0));
        p.rect_filled(r, 9.0, back);
        p.galley(r.center() - g.size() / 2.0, g, TEXT);
    }
}

pub fn poster_height(width: f32) -> f32 {
    width * 1.5 + 41.0
}

/// Portrait card with title and year. `at` is the top left corner.
pub fn poster(ui: &Ui, cx: &mut Cx, at: Pos2, width: f32, item: &Item, id: Id) {
    let full = Rect::from_min_size(at, vec2(width, poster_height(width)));
    if !ui.is_rect_visible(full) {
        return;
    }
    let (tapped, k) = tap(ui, cx, full, id);
    let art = scaled(Rect::from_min_size(at, vec2(width, width * 1.5)), k);
    picture(ui, cx, art, item.poster(), 13.0);
    cx.mark(&item.name, art);
    if item.poster().is_none() {
        centred(ui.painter(), art.center(), &item.name, LABEL, TEXT_2, width - 14.0);
    }
    watched_badge(ui, art, item);
    if let Some(v) = item.progress() {
        progress_bar(ui, Rect::from_min_max(art.left_bottom() + vec2(9.0, -12.0), art.right_bottom() + vec2(-9.0, -8.5)), v);
    }
    let y = at.y + width * 1.5 + 6.0;
    text(ui.painter(), pos2(at.x + 1.0, y), &item.name, LABEL, TEXT, width - 2.0, 1);
    let sub = match item.kind() {
        Kind::Episode => item.episode_code().unwrap_or_default(),
        _ => item.production_year.map(|y| y.to_string()).unwrap_or_default(),
    };
    text(ui.painter(), pos2(at.x + 1.0, y + 17.0), &sub, CAPTION, TEXT_3, width - 2.0, 1);
    if tapped {
        cx.open(item);
    }
}

/// Landscape card for things to continue. Its play button plays at once, the rest opens details.
pub fn wide(ui: &Ui, cx: &mut Cx, at: Pos2, width: f32, item: &Item, id: Id) {
    let h = width * 9.0 / 16.0;
    let full = Rect::from_min_size(at, vec2(width, h + 44.0));
    if !ui.is_rect_visible(full) {
        return;
    }
    let (tapped, k) = tap(ui, cx, full, id);
    let art = scaled(Rect::from_min_size(at, vec2(width, h)), k);
    picture(ui, cx, art, item.wide(), 16.0);
    cx.mark(&item.name, art);
    let play = art.right_bottom() + vec2(-27.0, -31.0);
    let (play_tapped, pk) = tap(ui, cx, Rect::from_center_size(play, vec2(50.0, 50.0)), id.with("play"));
    ui.painter().circle_filled(play, 17.0 * pk, Color32::from_black_alpha(125));
    ui.painter().circle_stroke(play, 17.0 * pk, Stroke::new(1.0, Color32::from_white_alpha(90)));
    icon(ui.painter(), play + vec2(1.0, 0.0), ph::PLAY, 15.0, TEXT, true);
    if let Some(v) = item.progress() {
        progress_bar(ui, Rect::from_min_max(art.left_bottom() + vec2(12.0, -11.0), art.right_bottom() + vec2(-12.0, -7.5)), v);
    }
    let code = item.episode_code().unwrap_or_default();
    let (title, sub) = match (&item.series_name, item.kind()) {
        (Some(s), Kind::Episode) => (s.as_str(), format!("{code} \u{00b7} {}", item.remaining_label().unwrap_or_else(|| item.name.clone()))),
        _ => (item.name.as_str(), item.remaining_label().or(item.production_year.map(|y| y.to_string())).unwrap_or_default()),
    };
    text(ui.painter(), at + vec2(2.0, h + 7.0), title, BODY_SEMI, TEXT, width - 4.0, 1);
    text(ui.painter(), at + vec2(2.0, h + 26.0), &sub, CAPTION, TEXT_2, width - 4.0, 1);
    if play_tapped {
        cx.play(&item.id, PlayFrom::Resume);
    } else if tapped {
        cx.open(item);
    }
}

/// A titled row of cards that scrolls sideways. Returns the y below it.
pub fn row(ui: &Ui, cx: &mut Cx, y: f32, title: &str, items: &[Item], landscape: bool, id: Id) -> f32 {
    let screen = ui.max_rect();
    let width = if landscape { 238.0 } else { 122.0 };
    let height = if landscape { width * 9.0 / 16.0 + 44.0 } else { poster_height(width) };
    let top = y + 36.0;
    let area = Rect::from_min_size(pos2(screen.left(), top), vec2(screen.width(), height));
    if ui.is_rect_visible(area.expand2(vec2(0.0, 40.0))) {
        text(ui.painter(), pos2(screen.left() + MARGIN, y), title, HEADING, TEXT, screen.width() - 2.0 * MARGIN, 1);
        let step = width + POSTER_GAP;
        let x0 = screen.left() + MARGIN - cx.scroll.offset(id);
        for (i, item) in items.iter().enumerate() {
            let at = pos2(x0 + i as f32 * step, top);
            if landscape {
                wide(ui, cx, at, width, item, id.with(i));
            } else {
                poster(ui, cx, at, width, item, id.with(i));
            }
        }
        cx.scroll.region(id, Axis::X, area, items.len() as f32 * step - POSTER_GAP + 2.0 * MARGIN);
    }
    top + height + 22.0
}

/// Grey shapes where a row will appear.
pub fn row_placeholder(ui: &Ui, y: f32, landscape: bool) -> f32 {
    let s = ui.max_rect();
    let size = if landscape { vec2(238.0, 134.0) } else { vec2(122.0, 183.0) };
    let p = ui.painter();
    p.rect_filled(Rect::from_min_size(pos2(s.left() + MARGIN, y + 4.0), vec2(150.0, 16.0)), 8.0, FILL);
    for i in 0..4 {
        p.rect_filled(Rect::from_min_size(pos2(s.left() + MARGIN + i as f32 * (size.x + POSTER_GAP), y + 36.0), size), 14.0, FILL);
    }
    y + 36.0 + size.y + 66.0
}

#[derive(Clone, Copy, PartialEq)]
pub enum Look {
    Primary,
    Secondary,
    Danger,
}

pub fn button_width(ui: &Ui, label: &str, has_icon: bool) -> f32 {
    layout(ui.painter(), label, BODY_SEMI, TEXT, 400.0, 1).size().x + if has_icon { 60.0 } else { 40.0 }
}

pub fn button(ui: &Ui, cx: &mut Cx, rect: Rect, label: &str, glyph: Option<(&str, bool)>, look: Look, id: Id) -> bool {
    let (tapped, k) = tap(ui, cx, rect, id);
    cx.mark(label, rect);
    let r = scaled(rect, k);
    let p = ui.painter();
    let (fill, ink) = match look {
        Look::Primary => (ACCENT, ON_ACCENT),
        Look::Secondary => (Color32::from_white_alpha(34), TEXT),
        Look::Danger => (DANGER.gamma_multiply(0.22), DANGER),
    };
    let radius = CornerRadius::same((r.height() / 2.0) as u8);
    p.rect_filled(r, radius, fill);
    if look != Look::Primary {
        p.rect_stroke(r, radius, Stroke::new(0.7, Color32::from_white_alpha(46)), StrokeKind::Inside);
    }
    let g = layout(p, label, BODY_SEMI, ink, r.width() - 16.0, 1);
    let icon_w = if glyph.is_some() { 24.0 } else { 0.0 };
    let x = r.center().x - (g.size().x + icon_w) / 2.0;
    if let Some((s, filled)) = glyph {
        icon(p, pos2(x + 8.0, r.center().y), s, 18.0, ink, filled);
    }
    p.galley(pos2(x + icon_w, r.center().y - g.size().y / 2.0), g, ink);
    tapped
}

/// Says what went wrong and offers a retry. Returns the y below it.
pub fn failure(ui: &Ui, cx: &mut Cx, y: f32, message: &str) -> f32 {
    let s = ui.max_rect();
    let w = (s.width() - 2.0 * MARGIN).min(420.0);
    let x = s.center().x - w / 2.0;
    let r = text(ui.painter(), pos2(x, y), message, BODY, TEXT_2, w, 6);
    let b = Rect::from_min_size(pos2(x, r.bottom() + 14.0), vec2(120.0, 44.0));
    if button(ui, cx, b, "Try again", None, Look::Secondary, ui.scope_id().with("retry")) {
        cx.send(Msg::Refresh);
    }
    b.bottom() + 24.0
}

pub fn note(ui: &Ui, y: f32, message: &str) -> f32 {
    let s = ui.max_rect();
    text(ui.painter(), pos2(s.left() + MARGIN, y), message, BODY, TEXT_2, s.width() - 2.0 * MARGIN, 4).bottom() + 20.0
}

pub fn chip(ui: &Ui, at: Pos2, label: &str) -> f32 {
    let p = ui.painter();
    let g = layout(p, label, TAB, TEXT_2, 200.0, 1);
    let r = Rect::from_min_size(at, vec2(g.size().x + 12.0, 19.0));
    p.rect_stroke(r, 5.0, Stroke::new(1.0, Color32::from_white_alpha(80)), StrokeKind::Inside);
    p.galley(r.center() - g.size() / 2.0, g, TEXT_2);
    r.right() + 7.0
}

pub fn spinner(ui: &Ui, centre: Pos2, time: f64) {
    let p = ui.painter();
    for i in 0..8 {
        let a = i as f32 / 8.0 * std::f32::consts::TAU;
        let age = ((time * 1.1).fract() as f32 - i as f32 / 8.0).rem_euclid(1.0);
        p.circle_filled(centre + egui::Vec2::angled(a) * 9.0, 1.9, Color32::from_white_alpha((230.0 * (1.0 - age * 0.85)) as u8));
    }
    ui.ctx().request_repaint();
}

pub const SWITCH_ROW: f32 = 48.0;

/// A label with an on/off switch at the right. Returns whether it was tapped.
pub fn switch(ui: &Ui, cx: &mut Cx, rect: Rect, label: &str, on: bool, id: Id) -> bool {
    let (tapped, _) = tap(ui, cx, rect, id);
    cx.mark(label, rect);
    let t = ui.ctx().animate_bool_with_time(id.with("on"), on, 0.16);
    let track = Rect::from_center_size(pos2(rect.right() - 25.0, rect.center().y), vec2(50.0, 30.0));
    let p = ui.painter();
    p.rect_filled(track, 15.0, Color32::from_white_alpha(38));
    p.rect_filled(track, 15.0, ACCENT.gamma_multiply(t));
    p.circle_filled(pos2(egui::lerp(track.left() + 15.0..=track.right() - 15.0, t), track.center().y), 12.0, TEXT);
    let g = layout(p, label, BODY, TEXT, rect.width() - 64.0, 2);
    p.galley(pos2(rect.left(), rect.center().y - g.size().y / 2.0), g, TEXT);
    tapped
}

/// Capsules to choose one of, wrapped over several lines. Returns the y below and what was tapped.
pub fn choices<S: AsRef<str>>(ui: &Ui, cx: &mut Cx, y: f32, labels: &[S], selected: Option<usize>, id: Id) -> (f32, Option<usize>) {
    let s = ui.max_rect();
    let (mut x, mut y, mut chosen) = (s.left() + MARGIN, y, None);
    for (i, label) in labels.iter().enumerate() {
        let on = selected == Some(i);
        let ink = if on { ON_ACCENT } else { TEXT };
        let g = layout(ui.painter(), label.as_ref(), LABEL, ink, s.width() - 2.0 * MARGIN - 28.0, 1);
        let w = g.size().x + 28.0;
        if x + w > s.right() - MARGIN && x > s.left() + MARGIN {
            (x, y) = (s.left() + MARGIN, y + 46.0);
        }
        let r = Rect::from_min_size(pos2(x, y), vec2(w, 38.0));
        if capsule(ui, cx, r, label.as_ref(), g, on, id.with(i)) {
            chosen = Some(i);
        }
        x = r.right() + 8.0;
    }
    (y + 38.0, chosen)
}

/// One selectable capsule. Returns whether it was tapped while not selected.
pub fn capsule(ui: &Ui, cx: &mut Cx, r: Rect, name: &str, label: std::sync::Arc<egui::Galley>, on: bool, id: Id) -> bool {
    let (tapped, k) = tap(ui, cx, r, id);
    cx.mark(name, r);
    let shape = scaled(r, k);
    let round = r.height() / 2.0;
    ui.painter().rect_filled(shape, round, Color32::from_white_alpha(if on { 225 } else { 30 }));
    if !on {
        ui.painter().rect_stroke(shape, round, Stroke::new(0.7, Color32::from_white_alpha(46)), StrokeKind::Inside);
    }
    ui.painter().galley(r.center() - label.size() / 2.0, label, if on { ON_ACCENT } else { TEXT });
    tapped && !on
}

/// Round icon button in the page, 44 points to touch. `name` says what it does.
pub fn icon_button(ui: &Ui, cx: &mut Cx, centre: Pos2, name: &str, glyph: &str, ink: Color32, id: Id) -> bool {
    let r = Rect::from_center_size(centre, vec2(44.0, 44.0));
    let (tapped, k) = tap(ui, cx, r, id);
    cx.mark(name, r);
    ui.painter().circle_filled(centre, 18.0 * k, Color32::from_white_alpha(30));
    icon(ui.painter(), centre, glyph, 17.0, ink, false);
    tapped
}

/// Progress drawn as a ring.
pub fn ring(ui: &Ui, centre: Pos2, radius: f32, progress: f32) {
    let p = ui.painter();
    p.circle_stroke(centre, radius, Stroke::new(2.6, Color32::from_white_alpha(55)));
    const STEPS: usize = 48;
    let n = (progress.clamp(0.0, 1.0) * STEPS as f32).ceil() as usize;
    if n > 0 {
        let point = |i: usize| centre + egui::Vec2::angled((progress.clamp(0.0, 1.0) * i as f32 / n as f32) * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2) * radius;
        p.add(Shape::line((0..=n).map(point).collect(), Stroke::new(2.6, ACCENT)));
    }
}

/// A text field in the page. Returns whether the keyboard's Enter was pressed.
#[allow(clippy::too_many_arguments)]
pub fn field(ui: &mut Ui, cx: &mut Cx, rect: Rect, id: &str, value: &mut String, hint: &str, keyboard: Keyboard, paste: bool) -> bool {
    cx.mark(hint, rect);
    let id = Id::unique(id);
    if let Some((_, text)) = cx.pasted.take_if(|p| p.0 == id) {
        *value = text;
    }
    let focused = ui.memory(|m| m.has_focus(id));
    if focused {
        cx.keyboard = keyboard;
        let now = Some((id, cx.insets.keyboard as i32));
        if cx.insets.keyboard > 0.0 && cx.revealed != now {
            cx.revealed = now;
            // Leave room for the button that usually follows.
            let hidden = rect.bottom() + 74.0 - (ui.max_rect().bottom() - cx.insets.keyboard);
            if hidden > 0.0 {
                cx.scroll.nudge(cx.page, hidden);
                ui.ctx().request_repaint();
            }
        }
    }
    ui.painter().rect_filled(rect, 17.0, Color32::from_white_alpha(24));
    ui.painter().rect_stroke(rect, 17.0, Stroke::new(1.0, if focused { ACCENT } else { Color32::from_white_alpha(46) }), StrokeKind::Inside);
    let offer = paste && value.is_empty();
    // Selecting text by touch is not possible here, so a filled field can be emptied at once.
    let clear = !value.is_empty() && keyboard != Keyboard::Password;
    let inner = Rect::from_min_max(rect.min + vec2(16.0, 0.0), rect.max - vec2(if offer { 90.0 } else if clear { 46.0 } else { 12.0 }, 0.0));
    let edit = TextEdit::singleline(value)
        .id(id)
        .password(keyboard == Keyboard::Password)
        .font(font(T(16.0, 22.0, Weight::Regular)))
        .frame(egui::Frame::NONE)
        .hint_text(hint)
        .align(egui::Align2::LEFT_CENTER);
    let r = ui.put(inner, edit);
    if offer {
        let p = Rect::from_min_size(pos2(rect.right() - 78.0, rect.center().y - 22.0), vec2(73.0, 44.0));
        if tap(ui, cx, p, id.with("paste")).0 {
            cx.acts.push(Act::Paste(id));
        }
        centred(ui.painter(), p.center(), "Paste", LABEL, ACCENT, 70.0);
    }
    if clear {
        let c = Rect::from_center_size(pos2(rect.right() - 24.0, rect.center().y), vec2(44.0, 44.0));
        if tap(ui, cx, c, id.with("clear")).0 {
            value.clear();
            ui.memory_mut(|m| m.request_focus(id));
        }
        cx.mark(&format!("clear {hint}"), c);
        icon(ui.painter(), c.center(), ph::X_CIRCLE, 19.0, TEXT_3, true);
    }
    if !r.lost_focus() {
        return false;
    }
    // Everything up to Enter was for this field. Fast typing, or a slow frame, brings it all in one
    // frame, and the field that gets the focus next would take it a second time.
    ui.input_mut(|i| {
        let enter = i.events.iter().position(|e| matches!(e, egui::Event::Key { key: Key::Enter, pressed: true, .. }));
        if let Some(n) = enter {
            i.events.drain(..=n);
        }
        enter.is_some()
    })
}

/// A rounded card behind `rows` lines of `height`, with thin lines between them.
pub fn card(ui: &Ui, y: f32, rows: usize, height: f32) -> Rect {
    let s = ui.max_rect();
    let r = Rect::from_min_size(pos2(s.left() + MARGIN, y), vec2(s.width() - 2.0 * MARGIN, rows as f32 * height));
    ui.painter().rect_filled(r, 20.0, FILL);
    for i in 1..rows {
        ui.painter().hline(egui::Rangef::new(r.left() + 16.0, r.right()), y + i as f32 * height, Stroke::new(0.7, Color32::from_white_alpha(26)));
    }
    r
}
