use super::Load;
use crate::{chrome, theme::*, widgets::*, Action, Cx};
use egui::{pos2, Context, Id, Ui};
use egui_phosphor::regular as ph;
use jellyglass_core::models::Item;

#[derive(Default)]
pub struct Home {
    pub resume: Load<Vec<Item>>,
    pub next_up: Load<Vec<Item>>,
    /// Filled in as answers arrive, shown in the server's library order.
    latest: Vec<(Item, Vec<Item>)>,
}

const PULL: f32 = 70.0;

impl Home {
    pub fn set_latest(&mut self, library: Item, items: Vec<Item>) {
        match self.latest.iter_mut().find(|l| l.0.id == library.id) {
            Some(l) => l.1 = items,
            None => self.latest.push((library, items)),
        }
    }

    pub fn draw(&mut self, ui: &Ui, cx: &mut Cx, top: f32, id: Id) -> f32 {
        let s = ui.max_rect();
        let name = cx.session.as_ref().map(|s| s.user_name.clone()).unwrap_or_default();
        let mut y = top + cx.insets.top + 14.0;
        text(ui.painter(), pos2(s.left() + MARGIN, y), "Welcome back", LABEL, TEXT_2, 260.0, 1);
        text(ui.painter(), pos2(s.left() + MARGIN, y + 17.0), &name, LARGE_TITLE, TEXT, s.width() - 110.0, 1);
        y += 74.0;

        // Pull to refresh: the spinner lives in the gap the pull opens.
        let pulled = -cx.scroll.offset(id);
        if cx.scroll.pulled_down(id, PULL) {
            cx.act(Action::Refresh);
        }
        if pulled > 24.0 {
            spinner(ui, pos2(s.center().x, cx.insets.top + 10.0 + pulled * 0.4), cx.time);
        }

        let order: Vec<&String> = cx.libraries.value.iter().flatten().map(|l| &l.id).collect();
        self.latest.sort_by_key(|l| order.iter().position(|o| **o == l.0.id));
        let resume = self.resume.value.as_deref().unwrap_or_default();
        let next = self.next_up.value.as_deref().unwrap_or_default();
        cx.wallpaper = resume.iter().chain(next).chain(self.latest.iter().flat_map(|l| &l.1)).find_map(|i| i.poster());

        if self.resume.value.is_none() {
            if let Some(e) = &self.resume.error {
                return failure(ui, cx, y, e);
            }
            for landscape in [true, false, false] {
                y = row_placeholder(ui, y, landscape);
            }
            return y;
        }
        if !resume.is_empty() {
            y = row(ui, cx, y, "Continue watching", resume, true, id.with("resume"));
        }
        if !next.is_empty() {
            y = row(ui, cx, y, "Next up", next, true, id.with("next"));
        }
        for (lib, items) in self.latest.iter().filter(|l| !l.1.is_empty()) {
            y = row(ui, cx, y, &format!("Latest in {}", lib.name), items, false, id.with(&lib.id));
        }
        if let Some(e) = &self.resume.error {
            y = failure(ui, cx, y, e);
        }
        y
    }
}

pub fn draw_chrome(ctx: &Context, cx: &mut Cx, id: Id) {
    let s = ctx.content_rect();
    // Leaves with the header instead of covering content.
    let up = cx.scroll.offset(id).max(0.0);
    if up < 90.0 && chrome::round_button(ctx, cx, "settings", pos2(s.right() - MARGIN - 22.0, cx.insets.top + 44.0 - up), ph::GEAR_SIX) {
        cx.act(Action::OpenSettings);
    }
}
