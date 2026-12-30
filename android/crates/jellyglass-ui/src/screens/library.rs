use super::home::offline_note;
use crate::{chrome, library_name, theme::*, widgets::*, Act, Cx, Menu};
use egui::{pos2, vec2, Context, Id, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{Connection, Library, Msg, PageData, State};

pub const UNNAMED: &str = "Library";

fn loaded(s: &State) -> Option<&Library> {
    match s.page(&s.current_page()?)?.value.as_ref()? {
        PageData::Library(l) => Some(l),
        _ => None,
    }
}

pub(crate) fn draw(ui: &Ui, cx: &mut Cx, s: &State, _library: &str, top: f32, id: Id) -> f32 {
    let screen = ui.max_rect();
    let page = s.current_page().and_then(|k| s.page(&k));
    let y0 = offline_note(ui, cx, s, top + cx.insets.top + 72.0);
    let error = page.and_then(|p| p.error.as_ref());
    let list = loaded(s);
    if let (Some(e), None) = (error, list) {
        return failure(ui, cx, y0, &e.message);
    }
    if list.is_some_and(|l| l.total == 0) {
        return note(ui, y0, "This library is empty.");
    }
    let items = list.map(|l| l.items.as_slice()).unwrap_or_default();
    cx.wallpaper = items.first().and_then(|i| i.poster()).map(Into::into);
    let (cols, w) = columns(screen.width());
    let step = vec2(w + POSTER_GAP, poster_height(w) + 14.0);
    // Space for everything, so that the page does not grow while it is scrolled.
    let count = list.map_or(18, |l| l.total.max(l.items.len()));
    let rows = count.div_ceil(cols);
    let first = ((screen.top() - y0) / step.y).floor().max(0.0) as usize;
    let last = (((screen.bottom() - y0) / step.y).ceil().max(0.0) as usize).min(rows);
    for i in first * cols..(last * cols).min(count) {
        let at = pos2(screen.left() + MARGIN + (i % cols) as f32 * step.x, y0 + (i / cols) as f32 * step.y);
        match items.get(i) {
            Some(item) => poster(ui, cx, at, w, item, id.with(&item.id)),
            None => {
                ui.painter().rect_filled(Rect::from_min_size(at, vec2(w, w * 1.5)), 13.0, FILL);
            }
        }
    }
    // Two screens ahead. After a failure only "Try again" asks, or this would hammer a server that is down.
    let idle = page.is_some_and(|p| !p.refreshing && p.error.is_none());
    if idle && items.len() < count && (last + 8) * cols > items.len() {
        cx.send(Msg::LoadMore);
    }
    let end = y0 + rows as f32 * step.y;
    match error.filter(|_| s.connection != Connection::Offline) {
        Some(e) => failure(ui, cx, end, &e.message),
        None => end,
    }
}

pub(crate) fn draw_chrome(ctx: &Context, cx: &mut Cx, s: &State, library: &str) {
    let name = library_name(s, library);
    let title = match loaded(s) {
        Some(l) => format!("{name}  \u{00b7}  {}", l.total),
        None => name,
    };
    chrome::title_capsule(ctx, cx, &title, 1.0);
    if chrome::round_button(ctx, cx, "sort", pos2(ctx.content_rect().right() - MARGIN - 20.0, cx.insets.top + 32.0), ph::SORT_ASCENDING) {
        cx.acts.push(Act::Menu(Some(Menu::Sort)));
    }
}

/// Number of poster columns and their width.
pub fn columns(screen: f32) -> (usize, f32) {
    let inner = screen - 2.0 * MARGIN;
    let cols = ((inner + POSTER_GAP) / (96.0 + POSTER_GAP)).floor().max(2.0);
    (cols as usize, (inner + POSTER_GAP) / cols - POSTER_GAP)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_columns_on_phones() {
        for w in [360.0, 390.0, 412.0, 430.0] {
            assert_eq!(columns(w).0, 3, "{w}");
        }
        assert!(columns(900.0).0 >= 7);
    }
}
