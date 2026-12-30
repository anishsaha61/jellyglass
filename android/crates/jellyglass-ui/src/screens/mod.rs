pub mod detail;
pub mod home;
pub mod library;
pub mod login;
pub mod search;
pub mod settings;

use crate::{chrome, scroll::Axis, Cx, Page, Screen};
use egui::{Context, Id, Ui};
use jellyglass_core::Error;

/// Remote data. A failed refresh keeps the old value.
#[derive(Clone, Debug)]
pub struct Load<T> {
    pub value: Option<T>,
    pub loading: bool,
    pub error: Option<String>,
}

impl<T> Default for Load<T> {
    fn default() -> Self {
        Self { value: None, loading: false, error: None }
    }
}

impl<T> Load<T> {
    pub fn start(&mut self) {
        self.loading = true;
    }

    pub fn finish(&mut self, r: Result<T, Error>) {
        self.loading = false;
        match r {
            Ok(v) => (self.value, self.error) = (Some(v), None),
            Err(e) => self.error = Some(e.user_message()),
        }
    }
}

pub fn scroll_id(uid: u64) -> Id {
    Id::unique(("page", uid))
}

impl Page {
    pub fn draw(&mut self, ui: &mut Ui, cx: &mut Cx) {
        let id = scroll_id(self.uid);
        let screen = ui.max_rect();
        let top = screen.top() - cx.scroll.offset(id);
        let end = match &mut self.screen {
            Screen::Home(h) => h.draw(ui, cx, top, id),
            Screen::Libraries => library::draw_libraries(ui, cx, top, id),
            Screen::Library(l) => l.draw(ui, cx, top, id),
            Screen::Detail(d) => d.draw(ui, cx, top, id),
            Screen::Search(s) => s.draw(ui, cx, top, id),
            Screen::Settings => settings::draw(ui, cx, top),
        };
        let bottom = (cx.insets.bottom + chrome::BAR_SPACE).max(cx.insets.keyboard + 16.0);
        cx.scroll.region(id, Axis::Y, screen, end - top + bottom);
    }

    pub fn draw_chrome(&mut self, ctx: &Context, cx: &mut Cx, depth: usize) {
        if depth > 1 {
            chrome::back_button(ctx, cx);
        }
        match &mut self.screen {
            Screen::Library(l) => l.draw_chrome(ctx, cx),
            Screen::Search(s) => s.draw_chrome(ctx, cx),
            Screen::Detail(d) => d.draw_chrome(ctx, cx, scroll_id(self.uid)),
            Screen::Home(_) => home::draw_chrome(ctx, cx, scroll_id(self.uid)),
            _ => {}
        }
    }
}
