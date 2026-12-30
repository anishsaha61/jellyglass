use super::{detail::episode_row, library::columns, Load};
use crate::{
    chrome,
    gpu::{glass, Glass},
    theme::*,
    widgets::*,
    Action, Cx,
};
use egui::{pos2, vec2, Context, Id, Order, Rect, TextEdit, Ui};
use egui_phosphor::regular as ph;
use jellyglass_core::models::{Item, Kind};

#[derive(Default)]
pub struct Search {
    pub text: String,
    /// The term the current results belong to.
    pub asked: String,
    pub results: Load<Vec<Item>>,
    changed_at: f64,
}

/// Wait for a pause in typing before asking the server.
const DELAY: f64 = 0.35;

impl Search {
    pub fn draw(&mut self, ui: &Ui, cx: &mut Cx, top: f32, id: Id) -> f32 {
        let s = ui.max_rect();
        let mut y = top + cx.insets.top + 84.0;

        let term = self.text.trim();
        if term.is_empty() {
            self.asked.clear();
            self.results = Load::default();
            icon(ui.painter(), pos2(s.center().x, y + 120.0), ph::FILM_SLATE, 44.0, TEXT_3, false);
            centred(ui.painter(), pos2(s.center().x, y + 166.0), "Find films, series and episodes", BODY, TEXT_2, s.width() - 40.0);
            return y;
        }
        if term != self.asked {
            let wait = self.changed_at + DELAY - cx.time;
            if wait <= 0.0 {
                self.asked = term.to_owned();
                cx.act(Action::Search(self.asked.clone()));
            } else {
                ui.ctx().request_repaint_after(std::time::Duration::from_secs_f64(wait));
            }
        }
        if let Some(e) = self.results.error.clone() {
            let r = text(ui.painter(), pos2(s.left() + MARGIN, y), &e, BODY, TEXT_2, s.width() - 2.0 * MARGIN, 5);
            if button(ui, cx, Rect::from_min_size(pos2(r.left(), r.bottom() + 14.0), vec2(120.0, 44.0)), "Try again", None, Look::Secondary, id.with("retry")) {
                cx.act(Action::Search(self.asked.clone()));
            }
            return y + 200.0;
        }
        let Some(all) = &self.results.value else {
            spinner(ui, pos2(s.center().x, y + 60.0), cx.time);
            return y;
        };
        if all.is_empty() {
            return note(ui, y, &format!("Nothing matches \u{201c}{}\u{201d}.", self.asked));
        }
        let (episodes, titles): (Vec<_>, Vec<_>) = all.iter().partition(|i| i.kind() == Kind::Episode);
        cx.wallpaper = titles.first().or(episodes.first()).and_then(|i| i.poster());
        let (cols, w) = columns(s.width());
        let step = vec2(w + POSTER_GAP, poster_height(w) + 14.0);
        for (i, item) in titles.iter().enumerate() {
            poster(ui, cx, pos2(s.left() + MARGIN + (i % cols) as f32 * step.x, y + (i / cols) as f32 * step.y), w, item, id.with(&item.id));
        }
        y += titles.len().div_ceil(cols) as f32 * step.y;
        if !episodes.is_empty() {
            text(ui.painter(), pos2(s.left() + MARGIN, y), "Episodes", HEADING, TEXT, 200.0, 1);
            y += 38.0;
            for e in episodes {
                // Out of context an episode needs its series' name.
                let mut e = e.clone();
                if let Some(series) = &e.series_name {
                    e.name = format!("{series}: {}", e.name);
                }
                e.index_number = None;
                y = episode_row(ui, cx, y, &e, id.with(&e.id)) + 14.0;
            }
        }
        y
    }

    pub fn draw_chrome(&mut self, ctx: &Context, cx: &mut Cx) {
        let s = ctx.content_rect();
        let rect = Rect::from_min_size(pos2(s.left() + MARGIN, cx.insets.top + 12.0), vec2(s.width() - 2.0 * MARGIN, 50.0));
        chrome::float(ctx, "search", rect, Order::Foreground, |ui| {
            glass(ui.painter(), rect, Glass { bezel: 14.0, bend: 24.0, frost: 0.85, ..Glass::CLEAR });
            icon(ui.painter(), pos2(rect.left() + 26.0, rect.center().y), ph::MAGNIFYING_GLASS, 19.0, TEXT_2, false);
            let field = Rect::from_min_max(pos2(rect.left() + 46.0, rect.top()), pos2(rect.right() - 46.0, rect.bottom()));
            let edit = TextEdit::singleline(&mut self.text).id(Id::unique("search-field")).font(font(T(16.0, 22.0, Weight::Regular))).frame(egui::Frame::NONE).hint_text("Search").align(egui::Align2::LEFT_CENTER);
            if ui.put(field, edit).changed() {
                self.changed_at = cx.time;
            }
            if !self.text.is_empty() {
                let c = pos2(rect.right() - 25.0, rect.center().y);
                if tap(ui, cx, Rect::from_center_size(c, vec2(44.0, 44.0)), Id::unique("search-clear")).0 {
                    self.text.clear();
                    ui.memory_mut(|m| m.request_focus(Id::unique("search-field")));
                }
                icon(ui.painter(), c, ph::X_CIRCLE, 20.0, TEXT_2, true);
            }
        });
    }
}
