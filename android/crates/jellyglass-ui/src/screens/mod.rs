pub mod add;
pub mod app_update;
pub mod detail;
pub mod discover;
pub mod downloads;
pub mod hero;
pub mod home;
pub mod library;
pub mod login;
pub mod releases;
pub mod requests;
pub mod search;
pub mod settings;
pub mod torrents;

use crate::{chrome, scroll::Axis, theme::*, Cx, Forms};
use egui::{pos2, Context, Id, Ui};
use jellyglass_app::{Overlay, PageData, PageKey, Route, State, Tab};

/// Identity of an open screen: where it is and what it shows.
pub(crate) fn id(tab: usize, depth: usize, route: Option<&Route>) -> Id {
    let what = match route {
        None => "",
        Some(Route::Library { id, .. } | Route::Item { id }) => id.as_str(),
        Some(Route::Season { season_id, .. }) => season_id.as_str(),
    };
    Id::unique(("screen", tab, depth, what))
}

/// Overlays that need the whole screen are drawn like pages.
pub(crate) fn is_sheet(o: &Overlay) -> bool {
    matches!(o, Overlay::AddMedia { .. } | Overlay::Releases { .. } | Overlay::Torrent { .. } | Overlay::AddTorrent | Overlay::TorrentLimits | Overlay::AppUpdate | Overlay::Seerr { .. })
}

/// The one on screen, and how many are below it.
pub(crate) fn sheet(s: &State) -> Option<(usize, &Overlay)> {
    s.nav.overlays.iter().enumerate().rev().find(|(_, o)| is_sheet(o))
}

/// `depth`: a title of Seerr can be open twice, one page leading to the next, each scrolled apart.
pub(crate) fn sheet_id(depth: usize, o: &Overlay) -> Id {
    match o {
        Overlay::AddMedia { service, index } => Id::unique(("add", *service, *index)),
        Overlay::Releases { target, .. } => Id::unique(("releases", *target)),
        Overlay::Torrent { hash } => Id::unique(("torrent", hash)),
        Overlay::AddTorrent => Id::unique("add-torrent"),
        Overlay::TorrentLimits => Id::unique("torrent-limits"),
        Overlay::AppUpdate => Id::unique("app-update-page"),
        Overlay::Seerr { kind, id } => Id::unique(("seerr", depth, *kind, *id)),
        _ => Id::unique("dialog"),
    }
}

/// Returns nothing; tells the scroller how long the page turned out to be.
pub(crate) fn draw(ui: &mut Ui, cx: &mut Cx, s: &State, forms: &mut Forms, id: Id) {
    let page = id;
    let screen = ui.max_rect();
    let top = screen.top() - cx.scroll.offset(id);
    let sheet = sheet(s).map(|(_, o)| match o {
        Overlay::AddMedia { service, index } => forms.add.draw(ui, cx, s, *service, *index, top),
        Overlay::Releases { target, title } => forms.releases.draw(ui, cx, s, *target, title, top),
        Overlay::Torrent { hash } => forms.torrents.draw_one(ui, cx, s, hash, top),
        Overlay::AddTorrent => forms.torrents.draw_add(ui, cx, s, top),
        Overlay::TorrentLimits => forms.torrents.draw_limits(ui, cx, s, top),
        Overlay::AppUpdate => app_update::draw(ui, cx, s, top),
        Overlay::Seerr { kind, id } => forms.discover.draw(ui, cx, s, *kind, *id, top, page),
        _ => top,
    });
    let end = match (s.nav.top(), s.nav.tab) {
        _ if sheet.is_some() => sheet.unwrap_or(top),
        (Some(Route::Library { id: library, .. }), _) => library::draw(ui, cx, s, library, top, id),
        (Some(Route::Item { id: item }), _) => detail::draw(ui, cx, s, item, top, id),
        (Some(Route::Season { series_id, season_id }), _) => detail::draw_season(ui, cx, s, series_id, season_id, top, id),
        (None, Tab::Home) => home::draw(ui, cx, s, top, id),
        (None, Tab::Search) => forms.search.draw(ui, cx, s, top, id),
        (None, Tab::Downloads) => downloads::draw(ui, cx, s, top),
        (None, Tab::Requests) => forms.requests.draw(ui, cx, s, &mut forms.torrents, top, id),
        (None, Tab::Settings) => settings::draw(ui, cx, s, &mut forms.arr, &mut forms.qbit, &mut forms.seerr, top),
    };
    let bottom = (cx.insets.bottom + chrome::BAR_SPACE).max(cx.insets.keyboard + 16.0);
    cx.scroll.region(id, Axis::Y, screen, end - top + bottom);
}

pub(crate) fn draw_chrome(ctx: &Context, cx: &mut Cx, s: &State, forms: &mut Forms, id: Id) {
    let sheet = sheet(s);
    if s.nav.top().is_some() || sheet.is_some() {
        chrome::back_button(ctx, cx);
    }
    if let Some((_, o)) = sheet {
        if let Overlay::Seerr { kind, id: title } = o {
            return forms.discover.draw_chrome(ctx, cx, s, *kind, *title, id);
        }
        let name = match o {
            Overlay::AddMedia { .. } => "Add",
            Overlay::Torrent { .. } => "Torrent",
            Overlay::AddTorrent => "Add torrent",
            Overlay::TorrentLimits => "Speed limits",
            Overlay::AppUpdate => "What's new",
            _ => "Releases",
        };
        return chrome::title_capsule(ctx, cx, name, 1.0);
    }
    match (s.nav.top(), s.nav.tab) {
        (Some(Route::Library { id: library, .. }), _) => library::draw_chrome(ctx, cx, s, library),
        (Some(Route::Item { id: item }), _) => detail::draw_chrome(ctx, cx, s, item, id),
        (None, Tab::Search) => forms.search.draw_chrome(ctx, cx, s),
        (None, Tab::Downloads) => downloads::draw_chrome(ctx, cx, s),
        _ => {}
    }
}

/// Large title of a tab's first screen. Returns the y below it.
pub(crate) fn title(ui: &Ui, cx: &Cx, top: f32, name: &str) -> f32 {
    let s = ui.max_rect();
    let y = top + cx.insets.top + 22.0;
    text(ui.painter(), pos2(s.left() + MARGIN, y), name, LARGE_TITLE, TEXT, s.width() - 40.0, 1);
    y + 58.0
}

/// Episodes of a season, if they are loaded.
pub(crate) fn episodes<'a>(s: &'a State, key: &PageKey) -> Option<&'a Vec<jellyglass_app::core::models::Item>> {
    match s.page(key)?.value.as_ref()? {
        PageData::Season(v) => Some(v),
        _ => None,
    }
}
