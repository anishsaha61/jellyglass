use super::{detail::episode_row, library::columns};
use crate::{
    chrome,
    gpu::{glass, Glass},
    theme::*,
    widgets::*,
    Cx, Keyboard,
};
use egui::{pos2, vec2, Context, Id, Order, Rect, TextEdit, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{core::models::Kind, Msg, State};

#[derive(Default)]
pub struct Search {
    text: String,
}

/// The floating field at the top of a search screen. Returns whether the text has changed.
pub(crate) fn search_field(ctx: &Context, cx: &mut Cx, text: &mut String, hint: &str) -> bool {
    let s = ctx.content_rect();
    let rect = Rect::from_min_size(pos2(s.left() + MARGIN, cx.insets.top + 12.0), vec2(s.width() - 2.0 * MARGIN, 50.0));
    let id = Id::unique(("search-field", hint));
    let mut changed = false;
    chrome::float(ctx, "search", rect, Order::Foreground, |ui| {
        glass(ui.painter(), rect, Glass { bezel: 14.0, bend: 24.0, frost: 0.85, ..Glass::CLEAR });
        icon(ui.painter(), pos2(rect.left() + 26.0, rect.center().y), ph::MAGNIFYING_GLASS, 19.0, TEXT_2, false);
        let field = Rect::from_min_max(pos2(rect.left() + 46.0, rect.top()), pos2(rect.right() - 46.0, rect.bottom()));
        let edit = TextEdit::singleline(text).id(id).font(font(T(16.0, 22.0, Weight::Regular))).frame(egui::Frame::NONE).hint_text(hint).align(egui::Align2::LEFT_CENTER);
        changed = ui.put(field, edit).changed();
        cx.mark(hint, field);
        if ui.memory(|m| m.has_focus(id)) {
            cx.keyboard = Keyboard::Search;
        }
        if !text.is_empty() {
            let c = pos2(rect.right() - 25.0, rect.center().y);
            let r = Rect::from_center_size(c, vec2(44.0, 44.0));
            if tap(ui, cx, r, id.with("clear")).0 {
                text.clear();
                changed = true;
                ui.memory_mut(|m| m.request_focus(id));
            }
            cx.mark("clear", r);
            icon(ui.painter(), c, ph::X_CIRCLE, 20.0, TEXT_2, true);
        }
    });
    changed
}

impl Search {
    pub(crate) fn draw(&mut self, ui: &Ui, cx: &mut Cx, state: &State, top: f32, id: Id) -> f32 {
        let s = ui.max_rect();
        let mut y = top + cx.insets.top + 84.0;
        if self.text.trim().is_empty() {
            icon(ui.painter(), pos2(s.center().x, y + 120.0), ph::FILM_SLATE, 44.0, TEXT_3, false);
            centred(ui.painter(), pos2(s.center().x, y + 166.0), "Find films, series and episodes", BODY, TEXT_2, s.width() - 40.0);
            return y;
        }
        let results = &state.search.results;
        let Some(all) = &results.value else {
            if let Some(e) = results.error.as_ref().filter(|_| !results.refreshing) {
                return failure(ui, cx, y, &e.message);
            }
            spinner(ui, pos2(s.center().x, y + 60.0), cx.time);
            return y;
        };
        if let Some(e) = results.error.as_ref().filter(|_| !results.refreshing) {
            y = failure(ui, cx, y, &e.message);
        }
        if all.is_empty() {
            return note(ui, y, &format!("Nothing matches \u{201c}{}\u{201d}.", state.search.term.trim()));
        }
        let (episodes, titles): (Vec<_>, Vec<_>) = all.iter().partition(|i| i.kind() == Kind::Episode);
        cx.wallpaper = titles.first().or(episodes.first()).and_then(|i| i.poster()).map(Into::into);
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
                y = episode_row(ui, cx, state, y, &e, id.with(&e.id)) + 14.0;
            }
        }
        y
    }

    pub(crate) fn draw_chrome(&mut self, ctx: &Context, cx: &mut Cx, _state: &State) {
        if search_field(ctx, cx, &mut self.text, "Search") {
            cx.send(Msg::SearchInput(self.text.clone()));
        }
    }
}
