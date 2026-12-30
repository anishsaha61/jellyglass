use crate::{chrome, theme::*, widgets::*, Action, Cx, Overlay};
use egui::{pos2, vec2, Context, Id, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_core::{
    models::{Item, Page},
    Error, ItemsQuery,
};
use std::collections::HashSet;

const PAGE: usize = 60;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Sort {
    #[default]
    Name,
    Added,
    Released,
    Rating,
}

impl Sort {
    pub const ALL: [Self; 4] = [Self::Name, Self::Added, Self::Released, Self::Rating];

    pub fn label(self) -> &'static str {
        match self {
            Self::Name => "Name",
            Self::Added => "Recently added",
            Self::Released => "Release date",
            Self::Rating => "Rating",
        }
    }

    fn query(self) -> (&'static str, bool) {
        match self {
            Self::Name => ("SortName", false),
            Self::Added => ("DateCreated,SortName", true),
            Self::Released => ("PremiereDate,SortName", true),
            Self::Rating => ("CommunityRating,SortName", true),
        }
    }
}

/// A library of any size: only pages near the screen are requested.
pub struct Library {
    pub library: Item,
    pub sort: Sort,
    items: Vec<Option<Item>>,
    total: Option<usize>,
    asked: HashSet<usize>,
    error: Option<String>,
    generation: u32,
}

impl Library {
    pub fn new(library: Item) -> Self {
        Self { library, sort: Sort::default(), items: Vec::new(), total: None, asked: HashSet::new(), error: None, generation: 0 }
    }

    pub fn reset(&mut self) {
        self.items.clear();
        self.total = None;
        self.asked.clear();
        self.error = None;
        self.generation += 1;
    }

    pub fn request(&mut self, page: usize) -> Option<(ItemsQuery, u32)> {
        if !self.asked.insert(page) {
            return None;
        }
        let (sort_by, descending) = self.sort.query();
        let types = match self.library.collection_type.as_deref() {
            Some("movies") => "Movie",
            Some("tvshows") => "Series",
            Some("boxsets") => "BoxSet",
            _ => "Movie,Series,Video,MusicVideo",
        };
        Some((ItemsQuery { parent_id: Some(self.library.id.clone()), types, sort_by, descending, search: None, start: page * PAGE, limit: PAGE }, self.generation))
    }

    pub fn receive(&mut self, page: usize, generation: u32, r: Result<Page<Item>, Error>) {
        if generation != self.generation {
            return; // sorted differently since
        }
        match r {
            Ok(p) => {
                self.error = None;
                self.total = Some(p.total_record_count);
                self.items.resize(p.total_record_count, None);
                for (slot, item) in self.items.iter_mut().skip(page * PAGE).zip(p.items) {
                    *slot = Some(item);
                }
            }
            // Its tiles stay grey; reopening or re-sorting asks again. Retrying from the draw loop
            // would hammer a server that is down.
            Err(e) => self.error = Some(e.user_message()),
        }
    }

    pub fn draw(&mut self, ui: &Ui, cx: &mut Cx, top: f32, id: Id) -> f32 {
        let s = ui.max_rect();
        let y0 = top + cx.insets.top + 72.0;
        cx.wallpaper = self.items.first().and_then(|i| i.as_ref()?.poster());
        if let (Some(e), None) = (&self.error, self.total) {
            return failure(ui, cx, y0, e);
        }
        if self.total == Some(0) {
            return note(ui, y0, "This library is empty.");
        }
        let (cols, w) = columns(s.width());
        let step = vec2(w + POSTER_GAP, poster_height(w) + 14.0);
        let count = self.total.unwrap_or(18);
        let rows = count.div_ceil(cols);
        let first = ((s.top() - y0) / step.y).floor().max(0.0) as usize;
        let last = (((s.bottom() - y0) / step.y).ceil().max(0.0) as usize).min(rows);
        for i in first * cols..(last * cols).min(count) {
            let at = pos2(s.left() + MARGIN + (i % cols) as f32 * step.x, y0 + (i / cols) as f32 * step.y);
            match self.items.get(i) {
                Some(Some(item)) => poster(ui, cx, at, w, item, id.with(&item.id)),
                _ => {
                    ui.painter().rect_filled(Rect::from_min_size(at, vec2(w, w * 1.5)), 13.0, FILL);
                }
            }
        }
        if self.total.is_some() {
            // About a screen ahead and behind.
            let near = (first.saturating_sub(4) * cols / PAGE)..=(((last + 4) * cols).min(count - 1) / PAGE);
            for page in near.filter(|p| !self.asked.contains(p)) {
                cx.act(Action::LibraryPage(page));
            }
        }
        let end = y0 + rows as f32 * step.y;
        match &self.error {
            Some(e) => failure(ui, cx, end, e),
            None => end,
        }
    }

    pub fn draw_chrome(&mut self, ctx: &Context, cx: &mut Cx) {
        let title = match self.total {
            Some(n) => format!("{}  \u{00b7}  {n}", self.library.name),
            None => self.library.name.clone(),
        };
        chrome::title_capsule(ctx, cx, &title, 1.0);
        if chrome::round_button(ctx, cx, "sort", pos2(ctx.content_rect().right() - MARGIN - 20.0, cx.insets.top + 32.0), ph::SORT_ASCENDING) {
            cx.act(Action::Show(Overlay::SortMenu(self.sort)));
        }
    }
}

/// Number of poster columns and their width.
pub fn columns(screen: f32) -> (usize, f32) {
    let inner = screen - 2.0 * MARGIN;
    let cols = ((inner + POSTER_GAP) / (96.0 + POSTER_GAP)).floor().max(2.0);
    (cols as usize, (inner + POSTER_GAP) / cols - POSTER_GAP)
}

/// The Library tab: one tile per library.
pub fn draw_libraries(ui: &Ui, cx: &mut Cx, top: f32, id: Id) -> f32 {
    let s = ui.max_rect();
    let mut y = top + cx.insets.top + 22.0;
    text(ui.painter(), pos2(s.left() + MARGIN, y), "Library", LARGE_TITLE, TEXT, s.width() - 40.0, 1);
    y += 58.0;
    let Some(libs) = cx.libraries.value.clone() else {
        if let Some(e) = cx.libraries.error.clone() {
            return failure(ui, cx, y, &e);
        }
        spinner(ui, pos2(s.center().x, y + 80.0), cx.time);
        return y;
    };
    if libs.is_empty() {
        return note(ui, y, "This account can't see any film or series libraries.");
    }
    cx.wallpaper = libs.iter().find_map(|l| l.wide());
    let cols = (s.width() / 420.0).ceil().max(1.0) as usize;
    let w = (s.width() - 2.0 * MARGIN - (cols - 1) as f32 * 14.0) / cols as f32;
    let h = w * 0.5;
    let step = h + 46.0;
    for (i, lib) in libs.iter().enumerate() {
        let r = Rect::from_min_size(pos2(s.left() + MARGIN + (i % cols) as f32 * (w + 14.0), y + (i / cols) as f32 * step), vec2(w, h));
        let (tapped, k) = tap(ui, cx, r, id.with(i));
        let r = scaled(r, k);
        picture(ui, cx, r, lib.wide().as_ref(), 20.0);
        // Jellyfin's own library artwork already has the name in it, so ours goes below.
        text(ui.painter(), r.left_bottom() + vec2(4.0, 8.0), &lib.name, HEADING, TEXT, w - 8.0, 1);
        if tapped {
            cx.act(Action::OpenLibrary(lib.clone()));
        }
    }
    y + libs.len().div_ceil(cols) as f32 * step
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(start: usize, n: usize, total: usize) -> Page<Item> {
        Page { items: (start..start + n).map(|i| Item { id: i.to_string(), ..Default::default() }).collect(), total_record_count: total, start_index: start }
    }

    #[test]
    fn pages_fill_their_slots_and_are_asked_once() {
        let mut l = Library::new(Item::default());
        let (q, g) = l.request(0).unwrap();
        assert_eq!((q.start, q.limit), (0, PAGE));
        assert!(l.request(0).is_none());
        l.receive(0, g, Ok(page(0, 60, 130)));
        let (q, g) = l.request(2).unwrap();
        assert_eq!(q.start, 120);
        l.receive(2, g, Ok(page(120, 10, 130)));
        assert_eq!(l.items.len(), 130);
        assert!(l.items[59].is_some() && l.items[60].is_none() && l.items[129].is_some());
    }

    #[test]
    fn answers_from_before_a_sort_change_are_dropped() {
        let mut l = Library::new(Item::default());
        let (_, old) = l.request(0).unwrap();
        l.sort = Sort::Added;
        l.reset();
        l.receive(0, old, Ok(page(0, 5, 5)));
        assert!(l.total.is_none());
        assert_eq!(l.request(0).unwrap().0.sort_by, "DateCreated,SortName");
    }

    #[test]
    fn three_columns_on_phones() {
        for w in [360.0, 390.0, 412.0, 430.0] {
            assert_eq!(columns(w).0, 3, "{w}");
        }
        assert!(columns(900.0).0 >= 7);
    }
}
