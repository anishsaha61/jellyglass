//! Everything that floats on glass: tab bar, header buttons, menus, dialogs, toasts.

use crate::{
    gpu::{glass, Glass},
    screens::library::Sort,
    theme::*,
    widgets::{button, tap, Look},
    Action, Cx, Overlay,
};
use egui::{pos2, vec2, Align2, Area, Color32, Context, Id, LayerId, Mesh, Order, Pos2, Rect, Sense, Shape, Ui};
use egui_phosphor::regular as ph;

/// Space the tab bar takes at the bottom, above the system inset.
pub const BAR_SPACE: f32 = 86.0;
const BAR_HEIGHT: f32 = 62.0;

const TABS: [(&str, &str); 3] = [("Home", ph::HOUSE), ("Library", ph::FILM_STRIP), ("Search", ph::MAGNIFYING_GLASS)];

/// A floating layer. It takes the touches that land on `rect`.
pub fn float(ctx: &Context, id: &str, rect: Rect, order: Order, draw: impl FnOnce(&mut Ui)) {
    Area::new(Id::unique(id)).order(order).fixed_pos(rect.min).constrain(false).movable(false).fade_in(false).sizing_pass(false).show(ctx, |ui| {
        ui.set_clip_rect(ctx.content_rect());
        ui.allocate_rect(rect, Sense::click());
        draw(ui);
    });
}

fn gradient(ui: &Ui, rect: Rect, top: Color32, bottom: Color32) {
    let mut m = Mesh::default();
    for (p, c) in [(rect.left_top(), top), (rect.right_top(), top), (rect.left_bottom(), bottom), (rect.right_bottom(), bottom)] {
        m.colored_vertex(p, c);
    }
    m.add_triangle(0, 1, 2);
    m.add_triangle(1, 2, 3);
    ui.painter().add(Shape::mesh(m));
}

/// Darken the page behind the status bar and the tab bar, so both stay readable over bright art.
pub fn scrims(ui: &Ui, cx: &Cx) {
    let s = ui.max_rect();
    let dark = Color32::from_black_alpha;
    gradient(ui, Rect::from_min_max(s.min, pos2(s.right(), s.top() + cx.insets.top + 26.0)), dark(130), dark(0));
    gradient(ui, Rect::from_min_max(pos2(s.left(), s.bottom() - cx.insets.bottom - 70.0), s.max), dark(0), dark(120));
}

#[derive(Default)]
pub struct TabBar {
    /// Position of the selection bead in tabs, and its speed.
    x: Option<f32>,
    v: f32,
}

impl TabBar {
    pub fn draw(&mut self, ctx: &Context, cx: &mut Cx, selected: usize) {
        let s = ctx.content_rect();
        let width = (s.width() - 2.0 * 26.0).min(400.0);
        let rect = Rect::from_center_size(pos2(s.center().x, s.bottom() - cx.insets.bottom.max(8.0) - 6.0 - BAR_HEIGHT / 2.0), vec2(width, BAR_HEIGHT));

        // Slightly bouncy spring, integrated in small steps.
        let target = selected as f32;
        let x = self.x.get_or_insert(target);
        let steps = (cx.dt / 0.004).ceil().max(1.0);
        let h = cx.dt / steps;
        for _ in 0..steps as u32 {
            self.v += ((target - *x) * 420.0 - self.v * 31.0) * h;
            *x += self.v * h;
        }
        if (target - *x).abs() < 0.002 && self.v.abs() < 0.02 {
            (*x, self.v) = (target, 0.0);
        } else {
            ctx.request_repaint();
        }
        let (x, v) = (*x, self.v);

        float(ctx, "tabs", rect, Order::Foreground, |ui| {
            glass(ui.painter(), rect, Glass::CLEAR);
            let inner = rect.shrink(4.0);
            let cell = inner.width() / TABS.len() as f32;
            // The bead stretches along its motion and thins a little, like a drop.
            let stretch = (v.abs() * 0.035).min(0.35);
            let bead = Rect::from_center_size(pos2(inner.left() + (x + 0.5) * cell, inner.center().y), vec2(cell * (1.0 + stretch), inner.height() * (1.0 - stretch * 0.28)));
            glass(ui.painter(), bead.intersect(inner), Glass::BEAD);
            for (i, (label, glyph)) in TABS.iter().enumerate() {
                let r = Rect::from_min_size(pos2(inner.left() + i as f32 * cell, inner.top()), vec2(cell, inner.height()));
                let (tapped, k) = tap(ui, cx, r, Id::unique(("tab", i)));
                let on = i == selected;
                // The bead marks the tab; tinted text on tinted glass is hard to read.
                let c = if on { TEXT } else { Color32::from_white_alpha(225) };
                icon(ui.painter(), r.center() - vec2(0.0, 8.0), glyph, 24.0 * k, c, on);
                centred(ui.painter(), r.center() + vec2(0.0, 15.0), label, TAB, c, cell);
                if tapped {
                    cx.act(Action::Tab(i));
                }
            }
        });
    }
}

/// Bottom of the row of floating header controls, below the status bar.
pub const HEADER: f32 = 62.0;

const SMALL: Glass = Glass { bezel: 13.0, bend: 24.0, shadow: 0.3, ..Glass::CLEAR };

/// Round glass button, 44 points.
pub fn round_button(ctx: &Context, cx: &Cx, name: &str, centre: Pos2, glyph: &str) -> bool {
    let rect = Rect::from_center_size(centre, vec2(44.0, 44.0));
    let mut tapped = false;
    float(ctx, name, rect, Order::Foreground, |ui| {
        let (t, k) = tap(ui, cx, rect, Id::unique((name, "button")));
        glass(ui.painter(), scaled(rect, k), SMALL);
        icon(ui.painter(), centre, glyph, 21.0, TEXT, false);
        tapped = t;
    });
    tapped
}

pub fn back_button(ctx: &Context, cx: &mut Cx) {
    let at = pos2(ctx.content_rect().left() + MARGIN + 20.0, cx.insets.top + 32.0);
    if round_button(ctx, cx, "back", at, ph::CARET_LEFT) {
        cx.act(Action::Back);
    }
}

/// Page title in a glass capsule, between the round buttons.
pub fn title_capsule(ctx: &Context, cx: &Cx, title: &str, alpha: f32) {
    if alpha <= 0.01 {
        return;
    }
    let s = ctx.content_rect();
    let centre = pos2(s.center().x, cx.insets.top + 32.0);
    let max = s.width() - 2.0 * (MARGIN + 54.0);
    let g = layout(&ctx.layer_painter(LayerId::background()), title, BODY_SEMI, TEXT.gamma_multiply(alpha), max - 36.0, 1);
    let rect = Rect::from_center_size(centre, vec2(g.size().x + 36.0, 44.0));
    float(ctx, "title", rect, Order::Foreground, |ui| {
        glass(ui.painter(), rect, Glass { opacity: alpha, ..SMALL });
        ui.painter().galley(rect.center() - g.size() / 2.0, g, TEXT);
    });
}

pub fn toast(ctx: &Context, cx: &Cx, message: &str) {
    let s = ctx.content_rect();
    let g = layout(&ctx.layer_painter(LayerId::background()), message, LABEL, TEXT, (s.width() - 90.0).min(420.0), 4);
    let rect = Align2::CENTER_BOTTOM.anchor_size(pos2(s.center().x, s.bottom() - cx.insets.bottom.max(cx.insets.keyboard) - BAR_SPACE - 8.0), g.size() + vec2(40.0, 26.0));
    float(ctx, "toast", rect, Order::Tooltip, |ui| {
        glass(ui.painter(), rect, Glass { radius: 24.0, ..Glass::SHEET });
        ui.painter().galley(rect.center() - g.size() / 2.0, g, TEXT);
    });
}

pub fn overlay(ctx: &Context, cx: &mut Cx, o: &Overlay) {
    let s = ctx.content_rect();
    let mut close = false;
    // Catches taps outside.
    float(ctx, "overlay-back", s, Order::Foreground, |ui| {
        ui.painter().rect_filled(s, 0.0, Color32::from_black_alpha(90));
        close = ui.interact(s, Id::unique("overlay-dismiss"), Sense::click()).clicked();
    });
    ctx.move_to_top(LayerId::new(Order::Foreground, Id::unique("overlay-back")));
    match o {
        Overlay::SortMenu(current) => {
            const ROW: f32 = 50.0;
            let size = vec2(232.0, ROW * Sort::ALL.len() as f32 + 12.0);
            let rect = Rect::from_min_size(pos2(s.right() - MARGIN - size.x, cx.insets.top + 64.0), size);
            float(ctx, "sort-menu", rect, Order::Tooltip, |ui| {
                glass(ui.painter(), rect, Glass { radius: 26.0, ..Glass::SHEET });
                for (i, sort) in Sort::ALL.into_iter().enumerate() {
                    let r = Rect::from_min_size(rect.min + vec2(0.0, 6.0 + i as f32 * ROW), vec2(size.x, ROW));
                    let (tapped, _) = tap(ui, cx, r, Id::unique(("sort", i)));
                    let on = sort == *current;
                    text(ui.painter(), r.left_center() + vec2(48.0, -10.0), sort.label(), BODY_SEMI, if on { ACCENT } else { TEXT }, 170.0, 1);
                    if on {
                        icon(ui.painter(), r.left_center() + vec2(28.0, 0.0), ph::CHECK, 18.0, ACCENT, false);
                    }
                    if tapped {
                        cx.act(Action::Sort(sort));
                    }
                }
            });
        }
        Overlay::ConvertVideo(id, opts) => {
            let body = "This phone can't play the video as it is. The server can convert it while you watch. That is heavy work for a small server and may stutter.";
            if dialog(ctx, cx, "Convert the video?", body, "Convert and play", Look::Primary) {
                cx.act(Action::Play(id.clone(), *opts));
            }
        }
        Overlay::SignOut => {
            if dialog(ctx, cx, "Sign out?", "You'll need your password to sign in again.", "Sign out", Look::Danger) {
                cx.act(Action::SignOut);
            }
        }
    }
    if close && cx.actions.is_empty() {
        cx.act(Action::CloseOverlay);
    }
}

fn dialog(ctx: &Context, cx: &mut Cx, title: &str, body: &str, confirm: &str, look: Look) -> bool {
    let s = ctx.content_rect();
    let width = (s.width() - 48.0).min(380.0);
    let g = layout(&ctx.layer_painter(LayerId::background()), body, BODY, TEXT_2, width - 48.0, 8);
    let rect = Rect::from_center_size(s.center(), vec2(width, g.size().y + 158.0));
    let (mut yes, mut no) = (false, false);
    float(ctx, "dialog", rect, Order::Tooltip, |ui| {
        glass(ui.painter(), rect, Glass::SHEET);
        text(ui.painter(), rect.min + vec2(24.0, 22.0), title, HEADING, TEXT, width - 48.0, 1);
        ui.painter().galley(rect.min + vec2(24.0, 56.0), g, TEXT_2);
        let y = rect.bottom() - 70.0;
        let small = (width - 60.0) * 0.38;
        no = button(ui, cx, Rect::from_min_size(pos2(rect.left() + 24.0, y), vec2(small, 48.0)), "Cancel", None, Look::Secondary, Id::unique("dialog-no"));
        yes = button(ui, cx, Rect::from_min_size(pos2(rect.left() + 36.0 + small, y), vec2(width - 60.0 - small, 48.0)), confirm, None, look, Id::unique("dialog-yes"));
    });
    if no {
        cx.act(Action::CloseOverlay);
    }
    yes
}
