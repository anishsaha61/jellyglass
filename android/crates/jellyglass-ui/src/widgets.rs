//! Building blocks shared by the screens.

use crate::{
    gpu::{controls_layer, glass, pressed, Glass},
    images::{cover_uv, fade, Art},
    scroll::Axis,
    theme::*,
    Act, Cx, Keyboard,
};
use egui::{epaint::RectShape, layers::ShapeIdx, pos2, vec2, Color32, Id, Key, Mesh, Order, Painter, Pos2, Rect, Sense, Shape, Stroke, StrokeKind, TextEdit, Ui};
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

/// Where a control is painted: above all of the page, so that its glass can show what is behind it.
/// On a dialog or the tab bar that is simply the same place.
pub fn over(ui: &Ui) -> Painter {
    let p = ui.painter().clone();
    if ui.layer_id().order == Order::Background {
        p.with_layer_id(controls_layer())
    } else {
        p
    }
}

/// Like [`over`], for egui's own widgets: moves what `draw` paints.
fn raise<R>(ui: &mut Ui, draw: impl FnOnce(&mut Ui) -> R) -> R {
    let (from, to) = (ui.layer_id(), over(ui).layer_id());
    let start = ui.ctx().graphics_mut(|g| g.entry(from).next_idx().0);
    let result = draw(ui);
    if from != to {
        ui.ctx().graphics_mut(|g| {
            let list = g.entry(from);
            let moved: Vec<_> = list.all_entries().skip(start).cloned().collect();
            (start..start + moved.len()).for_each(|i| list.reset_shape(ShapeIdx(i)));
            let list = g.entry(to);
            moved.into_iter().for_each(|s| {
                list.add(s.clip_rect, s.shape);
            });
        });
    }
    result
}

/// What a control's glass is tinted with.
#[derive(Clone, Copy, PartialEq)]
pub enum Tone {
    Clear,
    /// On a picture, which may be bright or busy.
    OnArt,
    /// The main action.
    Accent,
    /// One of several that is chosen.
    Chosen,
    /// What the button stands for is already so.
    Lit,
    Danger,
}

impl Tone {
    pub fn glass(self) -> Glass {
        let tint = |c: Color32, a: f32| Glass { tint: c.gamma_multiply(a), ..Glass::CONTROL };
        match self {
            Tone::Clear => Glass::CONTROL,
            Tone::OnArt => Glass { dim: 0.68, tint: Color32::from_black_alpha(46), ..Glass::CONTROL },
            Tone::Accent => tint(ACCENT, 0.80),
            Tone::Chosen => tint(Color32::WHITE, 0.80),
            Tone::Lit => tint(ACCENT, 0.24),
            Tone::Danger => tint(Color32::from_rgb(214, 40, 40), 0.30),
        }
    }

    pub fn ink(self) -> Color32 {
        match self {
            Tone::Clear | Tone::OnArt => TEXT,
            Tone::Accent | Tone::Chosen => ON_ACCENT,
            Tone::Lit => LIT,
            Tone::Danger => ON_DANGER,
        }
    }
}

/// The glass of every button. `k` is the scale from [`tap`]. Returns the colour for its label.
pub fn control(p: &Painter, rect: Rect, k: f32, tone: Tone) -> Color32 {
    let (rect, style) = pressed(rect, k, tone.glass());
    glass(p, rect, style);
    tone.ink()
}

pub fn round_control(p: &Painter, centre: Pos2, radius: f32, k: f32, tone: Tone) -> Color32 {
    control(p, Rect::from_center_size(centre, vec2(radius, radius) * 2.0), k, tone)
}

/// Small capsule that says what it does, 44 points to touch.
pub fn link(ui: &Ui, cx: &mut Cx, centre: Pos2, label: &str, tone: Tone, id: Id) -> bool {
    let p = &over(ui);
    let g = layout(p, label, LABEL, tone.ink(), 260.0, 1);
    let r = Rect::from_center_size(centre, vec2(g.size().x + 24.0, 32.0));
    let touch = r.expand2(vec2(0.0, 6.0));
    let (tapped, k) = tap(ui, cx, touch, id);
    cx.mark(label, touch);
    let ink = control(p, r, k, tone);
    p.galley(r.center() - g.size() / 2.0, g, ink);
    tapped
}

pub fn link_width(ui: &Ui, label: &str) -> f32 {
    layout(ui.painter(), label, LABEL, TEXT, 260.0, 1).size().x + 24.0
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
            over(ui).add(Shape::mesh(mesh));
        }
        None => {
            let mut mesh = Mesh::default();
            let grey = if cx.oled_black { 0.0 } else { 0.06 };
            band(&mut mesh, Rect::from_min_size(egui::epaint::WHITE_UV, egui::Vec2::ZERO), grey);
            over(ui).add(Shape::mesh(mesh));
        }
    }
}

/// A groove in glass, with the light part filled.
pub fn progress_bar(ui: &Ui, rect: Rect, progress: f32) {
    let p = &over(ui);
    glass(p, rect.expand2(vec2(0.5, 0.75)), Glass { rim: 0.55, dim: 0.55, tint: Color32::from_white_alpha(40), ..Glass::CONTROL });
    if progress <= 0.0 {
        return;
    }
    let mut done = rect;
    done.set_width((rect.width() * progress).max(rect.height()));
    p.rect_filled(done, 2.0, ACCENT);
}

/// Watched tick or number of unwatched episodes, top right of a poster.
fn watched_badge(ui: &Ui, rect: Rect, item: &Item) {
    let p = &over(ui);
    let c = rect.right_top() + vec2(-16.0, 16.0);
    if item.user_data.played {
        round_control(p, c, 10.0, 1.0, Tone::OnArt);
        icon(p, c, ph::CHECK, 12.0, TEXT, false);
    } else if let Some(n) = item.user_data.unplayed_item_count.filter(|n| *n > 0) {
        let g = layout(p, &n.min(999).to_string(), TAB, TEXT, 60.0, 1);
        let r = Rect::from_min_size(rect.right_top() + vec2(-g.size().x - 19.0, 6.0), vec2(g.size().x + 12.0, 18.0));
        control(p, r, 1.0, Tone::OnArt);
        p.galley(r.center() - g.size() / 2.0, g, TEXT);
    }
}

/// What the file is, bottom left of a picture, above a progress bar. A plain slab, not glass:
/// there can be dozens.
fn quality_badge(ui: &Ui, cx: &mut Cx, art: Rect, item: &Item) {
    let Some(label) = item.quality_label().filter(|_| cx.quality_labels) else { return };
    let p = ui.painter();
    let g = layout(p, label, QUALITY, TEXT, art.width() - 16.0, 1);
    let lift = if item.progress().is_some() { 17.0 } else { 7.0 };
    let r = Rect::from_min_size(art.left_bottom() + vec2(7.0, -lift - 16.0), vec2(g.size().x + 10.0, 16.0));
    p.rect_filled(r, 5.0, Color32::from_black_alpha(175));
    p.galley(r.center() - g.size() / 2.0, g, TEXT);
    cx.mark(&format!("quality {label}: {}", item.name), r);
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
    quality_badge(ui, cx, art, item);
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

/// The glass button on a picture that can be played.
pub fn play_bead(ui: &Ui, centre: Pos2, radius: f32, k: f32, watched: bool) {
    let p = &over(ui);
    let ink = round_control(p, centre, radius, k, Tone::OnArt);
    icon(p, centre + vec2(if watched { 0.0 } else { 1.0 }, 0.0), if watched { ph::CHECK } else { ph::PLAY }, radius * 0.86, ink, !watched);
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
    play_bead(ui, play, 18.0, pk, false);
    quality_badge(ui, cx, art, item);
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

/// From this width on, a screen is a tablet's: larger cards, wider margins.
pub const WIDE: f32 = 600.0;

/// Width of the cards in a row.
pub fn card_width(ui: &Ui, landscape: bool) -> f32 {
    match (ui.ctx().content_rect().size().min_elem() >= WIDE, landscape) {
        (false, true) => 238.0,
        (false, false) => 122.0,
        (true, true) => 296.0,
        (true, false) => 152.0,
    }
}

/// A titled row of cards that scrolls sideways. Returns the y below it.
pub fn row(ui: &Ui, cx: &mut Cx, y: f32, title: &str, items: &[impl std::borrow::Borrow<Item>], landscape: bool, id: Id) -> f32 {
    let screen = ui.max_rect();
    let width = card_width(ui, landscape);
    let height = if landscape { width * 9.0 / 16.0 + 44.0 } else { poster_height(width) };
    let top = y + 36.0;
    let area = Rect::from_min_size(pos2(screen.left(), top), vec2(screen.width(), height));
    if ui.is_rect_visible(area.expand2(vec2(0.0, 40.0))) {
        text(ui.painter(), pos2(screen.left() + MARGIN, y), title, HEADING, TEXT, screen.width() - 2.0 * MARGIN, 1);
        let step = width + POSTER_GAP;
        let x0 = screen.left() + MARGIN - cx.scroll.offset(id);
        for (i, item) in items.iter().enumerate() {
            let (item, at) = (item.borrow(), pos2(x0 + i as f32 * step, top));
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
    let width = card_width(ui, landscape);
    let size = vec2(width, if landscape { width * 9.0 / 16.0 } else { width * 1.5 });
    let p = ui.painter();
    p.rect_filled(Rect::from_min_size(pos2(s.left() + MARGIN, y + 4.0), vec2(150.0, 16.0)), 8.0, FILL);
    for i in 0..(s.width() / size.x) as usize + 1 {
        p.rect_filled(Rect::from_min_size(pos2(s.left() + MARGIN + i as f32 * (size.x + POSTER_GAP), y + 36.0), size), 14.0, FILL);
    }
    y + 36.0 + size.y + 66.0
}

pub fn button_width(ui: &Ui, label: &str, has_icon: bool) -> f32 {
    layout(ui.painter(), label, BODY_SEMI, TEXT, 400.0, 1).size().x + if has_icon { 60.0 } else { 40.0 }
}

pub fn button(ui: &Ui, cx: &mut Cx, rect: Rect, label: &str, glyph: Option<(&str, bool)>, tone: Tone, id: Id) -> bool {
    cx.mark(label, rect);
    quiet_button(ui, cx, rect, label, glyph, tone, id)
}

/// A button that the caller marks itself.
pub fn quiet_button(ui: &Ui, cx: &mut Cx, rect: Rect, label: &str, glyph: Option<(&str, bool)>, tone: Tone, id: Id) -> bool {
    let (tapped, k) = tap(ui, cx, rect, id);
    let p = &over(ui);
    let ink = control(p, rect, k, tone);
    let g = layout(p, label, BODY_SEMI, ink, rect.width() - 16.0, 1);
    let icon_w = if glyph.is_some() { 24.0 } else { 0.0 };
    let x = rect.center().x - (g.size().x + icon_w) / 2.0;
    if let Some((s, filled)) = glyph {
        icon(p, pos2(x + 8.0, rect.center().y), s, 18.0, ink, filled);
    }
    p.galley(pos2(x + icon_w, rect.center().y - g.size().y / 2.0), g, ink);
    tapped
}

/// A button that is busy.
pub fn waiting(ui: &Ui, rect: Rect, time: f64) {
    control(&over(ui), rect, 1.0, Tone::Clear);
    spinner(ui, rect.center(), time);
}

/// Says what went wrong and offers a retry. Returns the y below it.
pub fn failure(ui: &Ui, cx: &mut Cx, y: f32, message: &str) -> f32 {
    let s = ui.max_rect();
    let w = (s.width() - 2.0 * MARGIN).min(420.0);
    let x = s.center().x - w / 2.0;
    let r = text(ui.painter(), pos2(x, y), message, BODY, TEXT_2, w, 6);
    let b = Rect::from_min_size(pos2(x, r.bottom() + 14.0), vec2(120.0, 44.0));
    if button(ui, cx, b, "Try again", None, Tone::Clear, ui.scope_id().with("retry")) {
        cx.send(Msg::Refresh);
    }
    b.bottom() + 24.0
}

pub fn note(ui: &Ui, y: f32, message: &str) -> f32 {
    let s = ui.max_rect();
    text(ui.painter(), pos2(s.left() + MARGIN, y), message, BODY, TEXT_2, s.width() - 2.0 * MARGIN, 4).bottom() + 20.0
}

pub fn chip(ui: &Ui, at: Pos2, label: &str) -> f32 {
    let p = &over(ui);
    let g = layout(p, label, TAB, TEXT, 200.0, 1);
    let r = Rect::from_min_size(at, vec2(g.size().x + 14.0, 19.0));
    glass(p, r, Glass { bezel: 6.0, bend: 10.0, rim: 0.7, ..Glass::CONTROL });
    p.galley(r.center() - g.size() / 2.0, g, TEXT);
    r.right() + 7.0
}

pub fn spinner(ui: &Ui, centre: Pos2, time: f64) {
    let p = over(ui);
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
    let (tapped, k) = tap(ui, cx, rect, id);
    cx.mark(label, rect);
    let t = ui.ctx().animate_bool_with_time(id.with("on"), on, 0.16);
    let track = Rect::from_center_size(pos2(rect.right() - 27.0, rect.center().y), vec2(54.0, 30.0));
    let p = &over(ui);
    let colour = Color32::from_white_alpha(26).lerp_to_gamma(ACCENT.gamma_multiply(0.80), t);
    glass(p, track, Glass { tint: colour, ..Glass::CONTROL });
    let knob = Rect::from_center_size(pos2(egui::lerp(track.left() + 16.5..=track.right() - 16.5, t), track.center().y), vec2(27.0, 24.0));
    let (knob, style) = pressed(knob, k, Glass { bezel: 6.0, tint: Color32::WHITE.gamma_multiply(0.88), ..Glass::CONTROL });
    glass(p, knob, style);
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
    let p = over(ui);
    let ink = control(&p, r, k, if on { Tone::Chosen } else { Tone::Clear });
    p.galley(r.center() - label.size() / 2.0, label, ink);
    tapped && !on
}

/// Round icon button in the page, 44 points to touch. `name` says what it does.
pub fn icon_button(ui: &Ui, cx: &mut Cx, centre: Pos2, name: &str, glyph: &str, ink: Color32, id: Id) -> bool {
    let r = Rect::from_center_size(centre, vec2(44.0, 44.0));
    let (tapped, k) = tap(ui, cx, r, id);
    cx.mark(name, r);
    let p = &over(ui);
    round_control(p, centre, 18.0, k, Tone::Clear);
    icon(p, centre, glyph, 17.0, ink, false);
    tapped
}

/// In place of a button whose work is done.
pub fn done_bead(ui: &Ui, centre: Pos2) {
    let p = &over(ui);
    let ink = round_control(p, centre, 18.0, 1.0, Tone::Lit);
    icon(p, centre, ph::CHECK, 18.0, ink, false);
}

/// Progress drawn as a ring.
pub fn ring(ui: &Ui, centre: Pos2, radius: f32, progress: f32) {
    let p = &over(ui);
    p.circle_stroke(centre, radius, Stroke::new(2.6, Color32::from_white_alpha(55)));
    const STEPS: usize = 48;
    let n = (progress.clamp(0.0, 1.0) * STEPS as f32).ceil() as usize;
    if n > 0 {
        let point = |i: usize| centre + egui::Vec2::angled((progress.clamp(0.0, 1.0) * i as f32 / n as f32) * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2) * radius;
        p.add(Shape::line((0..=n).map(point).collect(), Stroke::new(2.6, ACCENT)));
    }
}

/// The slab a text field lies in.
pub fn field_glass(p: &Painter, rect: Rect, focused: bool) {
    glass(p, rect, Glass { radius: 26.0, bezel: 13.0, frost: 0.96, tint: if focused { ACCENT.gamma_multiply(0.13) } else { Glass::CONTROL.tint }, ..Glass::CONTROL });
    if focused {
        p.rect_stroke(rect, rect.height() / 2.0, Stroke::new(1.2, ACCENT), StrokeKind::Inside);
    }
}

/// Empties a text field.
pub fn clear_bead(ui: &Ui, cx: &mut Cx, centre: Pos2, id: Id) -> bool {
    let (tapped, k) = tap(ui, cx, Rect::from_center_size(centre, vec2(44.0, 44.0)), id);
    let p = &over(ui);
    let ink = round_control(p, centre, 11.0, k, Tone::Clear);
    icon(p, centre, ph::X, 12.0, ink, false);
    tapped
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
    let p = &over(ui);
    field_glass(p, rect, focused);
    let offer = paste && value.is_empty();
    // Selecting text by touch is not possible here, so a filled field can be emptied at once.
    let clear = !value.is_empty() && keyboard != Keyboard::Password;
    let inner = Rect::from_min_max(rect.min + vec2(16.0, 0.0), rect.max - vec2(if offer { 90.0 } else if clear { 46.0 } else { 12.0 }, 0.0));
    // egui would focus it at the first touch, so that scrolling with the finger on a field opened the keyboard.
    let tapped = !focused && tap(ui, cx, inner, id.with("tap")).0;
    let edit = TextEdit::singleline(value)
        .id(id)
        .interactive(focused)
        .password(keyboard == Keyboard::Password)
        .font(font(T(16.0, 22.0, Weight::Regular)))
        .frame(egui::Frame::NONE)
        .hint_text(hint)
        .align(egui::Align2::LEFT_CENTER);
    let r = raise(ui, |ui| ui.put(inner, edit));
    if tapped {
        cx.focus = Some(id);
        ui.ctx().request_repaint();
    }
    if offer {
        let at = pos2(rect.right() - 11.0 - link_width(ui, "Paste") / 2.0, rect.center().y);
        if link(ui, cx, at, "Paste", Tone::Lit, id.with("paste")) {
            cx.acts.push(Act::Paste(id));
        }
    }
    if clear {
        let c = Rect::from_center_size(pos2(rect.right() - 24.0, rect.center().y), vec2(44.0, 44.0));
        if clear_bead(ui, cx, c.center(), id.with("clear")) {
            value.clear();
            ui.memory_mut(|m| m.request_focus(id));
        }
        cx.mark(&format!("clear {hint}"), c);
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

/// A surface that groups content. It holds text, so it is a clear pane with a rim, not a lens.
pub fn pane(ui: &Ui, rect: Rect, radius: f32) {
    ui.painter().rect_filled(rect, radius, PANE);
    ui.painter().rect_stroke(rect, radius, Stroke::new(0.8, Color32::from_white_alpha(52)), StrokeKind::Inside);
}

/// A rounded card behind `rows` lines of `height`, with thin lines between them.
pub fn card(ui: &Ui, y: f32, rows: usize, height: f32) -> Rect {
    let s = ui.max_rect();
    let r = Rect::from_min_size(pos2(s.left() + MARGIN, y), vec2(s.width() - 2.0 * MARGIN, rows as f32 * height));
    pane(ui, r, 24.0);
    for i in 1..rows {
        ui.painter().hline(egui::Rangef::new(r.left() + 16.0, r.right()), y + i as f32 * height, Stroke::new(0.7, Color32::from_white_alpha(26)));
    }
    r
}
