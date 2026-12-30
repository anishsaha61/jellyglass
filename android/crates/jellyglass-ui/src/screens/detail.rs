use super::episodes;
use crate::{chrome, images::Art, now, scroll::Axis, theme::*, widgets::*, Cx};
use egui::{pos2, vec2, Color32, Context, Id, Rect, Sense, Stroke, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{
    arr::{ActionState, Command, ReleaseTarget, Service},
    core::models::{ImageRef, Item, Kind},
    ArrAction, Connection, Detail, Media, Msg, Overlay, PageData, PageKey, PlayFrom, Route, State,
};

fn art(item: &Item) -> Option<Art> {
    let image = if item.kind() == Kind::Episode { item.wide() } else { item.backdrop().or_else(|| item.poster()) };
    image.map(Into::into)
}

fn detail<'a>(s: &'a State, id: &str) -> Option<&'a Detail> {
    match s.page(&PageKey::Item { id: id.to_owned() })?.value.as_ref()? {
        PageData::Item(d) => Some(d),
        _ => None,
    }
}

fn hero_height(screen: Rect) -> f32 {
    (screen.width() * 1.05).min(screen.height() * 0.56)
}

/// 0 while the artwork is open, 1 once the page has scrolled past the title.
fn collapse(screen: Rect, cx: &Cx, offset: f32) -> f32 {
    let title_bottom = hero_height(screen) - 50.0;
    ((offset - (title_bottom - cx.insets.top - chrome::HEADER)) / 40.0).clamp(0.0, 1.0)
}

pub(crate) fn draw(ui: &Ui, cx: &mut Cx, s: &State, item_id: &str, top: f32, id: Id) -> f32 {
    // Until the page arrives: what a list, or a download, knows about it.
    let seed = Item { id: item_id.to_owned(), ..Default::default() };
    let item = s.item(item_id).unwrap_or(&seed);
    let end = draw_page(ui, cx, s, item, top, id);
    let screen = ui.max_rect();
    let t = collapse(screen, cx, cx.scroll.offset(id));
    if t > 0.0 {
        let height = cx.insets.top + chrome::HEADER;
        let full = Rect::from_min_size(screen.min, vec2(screen.width(), hero_height(screen)));
        collapsed_hero(ui, cx, full, height, art(item).as_ref(), t);
        // Buttons that have scrolled under the band must not react.
        ui.interact(Rect::from_min_size(screen.min, vec2(screen.width(), height)), id.with("header"), Sense::click());
    }
    end
}

pub(crate) fn draw_chrome(ctx: &Context, cx: &mut Cx, s: &State, item_id: &str, id: Id) {
    let t = collapse(ctx.content_rect(), cx, cx.scroll.offset(id));
    chrome::title_capsule(ctx, cx, s.item(item_id).map_or("", |i| &i.name), t);
}

fn draw_page(ui: &Ui, cx: &mut Cx, state: &State, item: &Item, top: f32, id: Id) -> f32 {
    let s = ui.max_rect();
    let full = detail(state, &item.id);
    let left = s.left() + MARGIN;
    let width = s.width() - 2.0 * MARGIN;
    cx.wallpaper = item.poster().or_else(|| item.backdrop()).map(Into::into);

    // Artwork: moves slower than the page, grows when pulled.
    let hero_h = hero_height(s);
    let off = cx.scroll.offset(id);
    if let Some(art) = art(item) {
        let stretch = (-off).max(0.0);
        let y = if off > 0.0 { s.top() - off * 0.55 } else { s.top() };
        hero(ui, cx, Rect::from_min_size(pos2(s.left() - stretch / 2.0, y), vec2(s.width() + stretch, hero_h + stretch)), &art);
    }

    let mut y = top + hero_h - 86.0;
    if let (Kind::Episode, Some(series)) = (item.kind(), &item.series_name) {
        let r = text(ui.painter(), pos2(left, y - 26.0), &format!("{series}  \u{203a}"), BODY_SEMI, ACCENT, width, 1);
        if tap(ui, cx, r.expand(10.0), id.with("series")).0 {
            if let Some(series_id) = item.series_id.clone() {
                if let Some(season_id) = item.season_id.clone() {
                    cx.send(Msg::SelectSeason { series_id: series_id.clone(), season_id });
                }
                cx.send(Msg::Open(Route::Item { id: series_id }));
            }
        }
    }
    y = text(ui.painter(), pos2(left, y), &item.name, TITLE, TEXT, width, 3).bottom() + 6.0;

    // Facts
    let mut facts: Vec<String> = Vec::new();
    facts.extend(item.episode_code().filter(|_| item.kind() == Kind::Episode));
    facts.extend(item.production_year.map(|y| y.to_string()));
    facts.extend(item.runtime_label().filter(|_| item.is_playable()));
    let mut x = left;
    if !facts.is_empty() {
        x = text(ui.painter(), pos2(x, y), &facts.join(" \u{00b7} "), LABEL, TEXT_2, width, 1).right() + 10.0;
    }
    if let Some(r) = item.community_rating {
        icon(ui.painter(), pos2(x + 6.0, y + 9.0), ph::STAR, 13.0, GOLD, true);
        x = text(ui.painter(), pos2(x + 16.0, y), &format!("{r:.1}"), LABEL, GOLD, 60.0, 1).right() + 10.0;
    }
    for b in item.official_rating.iter().cloned().chain(item.media_sources.first().map(|m| m.badges()).unwrap_or_default()) {
        if x < s.right() - MARGIN - 50.0 {
            x = chip(ui, pos2(x, y), &b);
        }
    }
    y += 34.0;

    // Buttons
    let next = full.and_then(|d| d.next_up.as_ref());
    if let Some(t) = if item.kind() == Kind::Series { next } else { Some(item).filter(|i| i.is_playable()) } {
        y = play_buttons(ui, cx, state, item, t, y, id);
    }

    let page = state.page(&PageKey::Item { id: item.id.clone() });
    let Some(d) = full else {
        // Without a page the server is needed for the rest, but a download can be played.
        let e = page.and_then(|p| p.error.as_ref()).filter(|_| state.local_copy(&item.id).is_none());
        if let Some(e) = e {
            return failure(ui, cx, y + 10.0, &e.message);
        }
        if page.is_some_and(|p| p.refreshing) {
            spinner(ui, pos2(s.center().x, y + 60.0), cx.time);
        }
        return story(ui, cx, item, y, id) + 60.0;
    };
    y = story(ui, cx, item, y, id);
    if item.kind() == Kind::Series {
        y = seasons(ui, cx, state, d, y, id);
    }
    y = managed(ui, cx, state, d, y, id);
    if !d.children.is_empty() {
        y = row(ui, cx, y, "In this collection", &d.children, false, id.with("members"));
    }
    y = cast(ui, cx, y, item, id.with("cast"));
    if !d.similar.is_empty() {
        y = row(ui, cx, y, "More like this", &d.similar, false, id.with("similar"));
    }
    if let Some(e) = page.and_then(|p| p.error.as_ref()).filter(|_| state.connection != Connection::Offline) {
        y = failure(ui, cx, y, &e.message);
    }
    y
}

/// The same title in Radarr or Sonarr, with its searches. Nothing if it is not there.
fn managed(ui: &Ui, cx: &mut Cx, state: &State, d: &Detail, y: f32, id: Id) -> f32 {
    let service = match d.item.kind() {
        Kind::Movie => Service::Radarr,
        Kind::Series => Service::Sonarr,
        _ => return y,
    };
    if state.requests.server(service).config.is_none() {
        return y;
    }
    if !std::mem::replace(&mut cx.view().asked, true) {
        cx.send(Msg::LoadManaged { item_id: d.item.id.clone() });
    }
    let Some(Some(media)) = state.requests.managed.get(&d.item.id).and_then(|l| l.value.as_ref()) else { return y };
    let Some(arr_id) = media.id() else { return y };
    let monitored = match media {
        Media::Movie(m) => m.monitored,
        Media::Series(x) => x.monitored,
    };
    let season = state.seasons.get(&d.item.id).and_then(|s| d.seasons.iter().find(|x| x.id == *s)?.index_number).map(i64::from);
    let (what, target, command) = match (service, season) {
        (Service::Radarr, _) => (d.item.name.clone(), ReleaseTarget::Movie { movie_id: arr_id }, Command::MoviesSearch(vec![arr_id])),
        (_, Some(n)) => (format!("{} \u{00b7} Season {n}", d.item.name), ReleaseTarget::Season { series_id: arr_id, season_number: n }, Command::SeasonSearch { series_id: arr_id, season_number: n }),
        _ => return y,
    };
    let s = ui.max_rect();
    let (left, w) = (s.left() + MARGIN, s.width() - 2.0 * MARGIN);
    let r = Rect::from_min_size(pos2(left, y), vec2(w, 160.0));
    ui.painter().rect_filled(r, 20.0, FILL);
    let inner = Rect::from_min_size(r.min + vec2(16.0, 8.0), vec2(w - 32.0, SWITCH_ROW));
    let on = monitored.unwrap_or(false);
    if switch(ui, cx, inner, &format!("Monitored by {}", service.label()), on, id.with("monitored")) {
        cx.send(Msg::Arr(service, ArrAction::SetMonitored { media: media.clone(), monitored: !on }));
    }
    let half = (w - 42.0) / 2.0;
    let b = Rect::from_min_size(pos2(left + 16.0, inner.bottom() + 4.0), vec2(half, 42.0));
    if button(ui, cx, b, "Find releases", None, Look::Secondary, id.with("releases")) {
        cx.send(Msg::FindReleases { target, title: what });
    }
    let action = ArrAction::Command(command);
    let label = if matches!(state.requests.sent.state(&action.key(service)), Some(ActionState::Sent)) { "Searching" } else { "Search now" };
    if button(ui, cx, b.translate(vec2(half + 10.0, 0.0)), label, None, Look::Secondary, id.with("search")) {
        cx.send(Msg::Arr(service, action));
    }
    let hint = Rect::from_min_size(pos2(left + 16.0, b.bottom() + 6.0), vec2(w - 32.0, 40.0));
    let (tapped, _) = tap(ui, cx, hint, id.with("remove"));
    let label = format!("Remove from {}", service.label());
    cx.mark(&label, hint);
    centred(ui.painter(), hint.center(), &label, LABEL, DANGER, hint.width());
    if tapped {
        cx.send(Msg::Show(Overlay::ConfirmDeleteMedia { service, id: arr_id, title: d.item.name.clone() }));
    }
    r.bottom() + 26.0
}

/// `t` is what plays: the item itself, or a series' next episode.
fn play_buttons(ui: &Ui, cx: &mut Cx, state: &State, item: &Item, t: &Item, mut y: f32, id: Id) -> f32 {
    let s = ui.max_rect();
    let (left, width) = (s.left() + MARGIN, s.width() - 2.0 * MARGIN);
    let resume = t.progress().is_some();
    let mut label = if resume { "Resume".to_string() } else { "Play".to_string() };
    if item.kind() == Kind::Series {
        label = format!("{label} {}", t.episode_code().unwrap_or_default());
    }
    let w = button_width(ui, &label, true).max(128.0);
    let r = Rect::from_min_size(pos2(left, y), vec2(w, 48.0));
    if state.preparing.as_ref().is_some_and(|p| p.item_id == t.id) {
        ui.painter().rect_filled(r, 24.0, Color32::from_white_alpha(34));
        spinner(ui, r.center(), cx.time);
    } else if button(ui, cx, r, &label, Some((ph::PLAY, true)), Look::Primary, id.with("play")) {
        cx.play(&t.id, PlayFrom::Resume);
    }
    let mut bx = left + w + 10.0;
    if resume {
        let r = Rect::from_min_size(pos2(bx, y), vec2(48.0, 48.0));
        if round(ui, cx, r, "Start over", ph::ARROW_COUNTER_CLOCKWISE, false, id.with("restart")) {
            cx.play(&t.id, PlayFrom::Start);
        }
        bx += 58.0;
    }
    if item.is_playable() {
        let watched = item.user_data.played;
        let r = Rect::from_min_size(pos2(bx, y), vec2(48.0, 48.0));
        if round(ui, cx, r, if watched { "Not watched" } else { "Watched" }, ph::CHECK, watched, id.with("played")) {
            cx.send(Msg::SetWatched { item_id: item.id.clone(), watched: !watched, at: now() });
        }
        let r = r.translate(vec2(58.0, 0.0));
        super::downloads::button_for(ui, cx, state, item, r, id.with("download"));
    }
    y += 60.0;
    if let (Some(p), Some(rest)) = (t.progress(), t.remaining_label()) {
        let bar = (width * 0.5).min(220.0);
        progress_bar(ui, Rect::from_min_size(pos2(left, y + 6.0), vec2(bar, 4.0)), p);
        text(ui.painter(), pos2(left + bar + 10.0, y - 1.0), &rest, CAPTION, TEXT_2, 140.0, 1);
        y += 24.0;
    }
    y
}

/// Round button next to "Play". `on`: what it does is already the case.
fn round(ui: &Ui, cx: &mut Cx, r: Rect, name: &str, glyph: &str, on: bool, id: Id) -> bool {
    let (tapped, k) = tap(ui, cx, r, id);
    cx.mark(name, r);
    let c = r.center();
    ui.painter().circle_filled(c, 24.0 * k, if on { ACCENT.gamma_multiply(0.28) } else { Color32::from_white_alpha(34) });
    ui.painter().circle_stroke(c, 23.6 * k, Stroke::new(0.7, Color32::from_white_alpha(46)));
    icon(ui.painter(), c, glyph, 20.0, if on { ACCENT } else { TEXT }, false);
    tapped
}

fn story(ui: &Ui, cx: &mut Cx, item: &Item, mut y: f32, id: Id) -> f32 {
    let s = ui.max_rect();
    let (left, width) = (s.left() + MARGIN, s.width() - 2.0 * MARGIN);
    y += 6.0;
    if let Some(t) = item.taglines.first().filter(|t| !t.is_empty()) {
        y = text(ui.painter(), pos2(left, y), t, BODY_SEMI, TEXT, width, 2).bottom() + 6.0;
    }
    if let Some(o) = item.overview.as_deref().filter(|o| !o.is_empty()) {
        let rows = if cx.view().expanded { 60 } else { 4 };
        let r = text(ui.painter(), pos2(left, y), o, BODY, TEXT_2, width, rows);
        if tap(ui, cx, r, id.with("overview")).0 {
            let v = cx.view();
            v.expanded = !v.expanded;
            ui.ctx().request_repaint();
        }
        y = r.bottom() + 10.0;
    }
    if !item.genres.is_empty() {
        y = text(ui.painter(), pos2(left, y), &item.genres.join(", "), CAPTION, TEXT_3, width, 2).bottom() + 10.0;
    }
    y + 12.0
}

fn seasons(ui: &Ui, cx: &mut Cx, state: &State, d: &Detail, mut y: f32, id: Id) -> f32 {
    if d.seasons.is_empty() {
        return y;
    }
    let s = ui.max_rect();
    let chosen = state.seasons.get(&d.item.id);
    let row_id = id.with("seasons");
    let start = s.left() + MARGIN - cx.scroll.offset(row_id);
    let mut x = start;
    for (i, season) in d.seasons.iter().enumerate() {
        let on = chosen == Some(&season.id);
        let g = layout(ui.painter(), &season.name, LABEL, if on { ON_ACCENT } else { TEXT }, 220.0, 1);
        let r = Rect::from_min_size(pos2(x, y), vec2(g.size().x + 30.0, 40.0));
        if capsule(ui, cx, r, &season.name, g, on, row_id.with(i)) {
            cx.send(Msg::SelectSeason { series_id: d.item.id.clone(), season_id: season.id.clone() });
        }
        x = r.right() + 8.0;
    }
    cx.scroll.region(row_id, Axis::X, Rect::from_min_size(pos2(s.left(), y), vec2(s.width(), 40.0)), x - start + 2.0 * MARGIN - 8.0);
    y += 56.0;
    match state.season_page() {
        Some(key) => episode_list(ui, cx, state, &key, y, id),
        None => y,
    }
}

fn episode_list(ui: &Ui, cx: &mut Cx, state: &State, key: &PageKey, mut y: f32, id: Id) -> f32 {
    let Some(list) = episodes(state, key) else {
        if let Some(e) = state.page(key).and_then(|p| p.error.as_ref()) {
            return failure(ui, cx, y, &e.message);
        }
        spinner(ui, pos2(ui.max_rect().center().x, y + 30.0), cx.time);
        return y + 300.0;
    };
    if list.is_empty() {
        return note(ui, y, "No episodes here yet.");
    }
    let new: Vec<&Item> = list.iter().filter(|e| state.downloads.job_for(&e.id).is_none() && !state.downloads.adding.contains(&e.id)).collect();
    if !new.is_empty() {
        let label = if new.len() == list.len() { "Download season".to_owned() } else { format!("Download {} more", new.len()) };
        let r = Rect::from_min_size(pos2(ui.max_rect().left() + MARGIN, y), vec2(button_width(ui, &label, true), 42.0));
        if button(ui, cx, r, &label, Some((ph::DOWNLOAD_SIMPLE, false)), Look::Secondary, id.with("download-season")) {
            for e in new {
                cx.send(Msg::AddDownload { item_id: e.id.clone() });
            }
        }
        y += 58.0;
    }
    for e in list {
        y = episode_row(ui, cx, state, y, e, id.with(&e.id)) + 14.0;
    }
    y + 14.0
}

/// A season on a page of its own.
pub(crate) fn draw_season(ui: &Ui, cx: &mut Cx, s: &State, series: &str, season: &str, top: f32, id: Id) -> f32 {
    let name = s.item(season).map_or("Episodes", |i| i.name.as_str());
    let y = super::title(ui, cx, top + 44.0, name);
    let key = PageKey::Season { series_id: series.to_owned(), season_id: season.to_owned() };
    episode_list(ui, cx, s, &key, y, id)
}

pub(crate) fn episode_row(ui: &Ui, cx: &mut Cx, state: &State, y: f32, e: &Item, id: Id) -> f32 {
    let s = ui.max_rect();
    let left = s.left() + MARGIN;
    let (w, h) = (132.0, 74.0);
    let r = Rect::from_min_size(pos2(left, y), vec2(s.width() - 2.0 * MARGIN, h));
    if ui.is_rect_visible(r) {
        let (tapped, _) = tap(ui, cx, r, id);
        let art = Rect::from_min_size(r.min, vec2(w, h));
        let (play, k) = tap(ui, cx, art, id.with("play"));
        let art = scaled(art, k);
        picture(ui, cx, art, e.wide(), 11.0);
        cx.mark(&format!("play {}", e.name), art);
        ui.painter().circle_filled(art.center(), 15.0, Color32::from_black_alpha(120));
        icon(ui.painter(), art.center() + vec2(1.0, 0.0), if e.user_data.played { ph::CHECK } else { ph::PLAY }, 13.0, TEXT, !e.user_data.played);
        if let Some(p) = e.progress() {
            progress_bar(ui, Rect::from_min_max(art.left_bottom() + vec2(8.0, -9.0), art.right_bottom() + vec2(-8.0, -6.0)), p);
        }
        let (x, tw) = (left + w + 13.0, r.width() - w - 13.0 - 42.0);
        let small = Rect::from_center_size(pos2(r.right() - 17.0, r.top() + 24.0), vec2(34.0, 34.0));
        super::downloads::button_for(ui, cx, state, e, small, id.with("download"));
        let title = match e.index_number {
            Some(n) => format!("{n}. {}", e.name),
            None => e.name.clone(),
        };
        let t = text(ui.painter(), pos2(x, y + 1.0), &title, LABEL, if e.user_data.played { TEXT_2 } else { TEXT }, tw, 2);
        let line = e.remaining_label().or(e.runtime_label()).unwrap_or_default();
        let m = text(ui.painter(), pos2(x, t.bottom() + 1.0), &line, CAPTION, TEXT_3, tw, 1);
        let rows = ((r.bottom() - m.bottom()) / CAPTION.1).floor() as usize;
        if let (Some(o), 1..) = (&e.overview, rows) {
            text(ui.painter(), pos2(x, m.bottom()), o, CAPTION, TEXT_2, tw, rows);
        }
        if play {
            cx.play(&e.id, PlayFrom::Resume);
        } else if tapped {
            cx.open(e);
        }
    }
    y + h
}

fn cast(ui: &Ui, cx: &mut Cx, y: f32, item: &Item, id: Id) -> f32 {
    let people: Vec<_> = item.people.iter().filter(|p| matches!(p.kind.as_str(), "Actor" | "GuestStar" | "Director")).take(24).collect();
    if people.is_empty() {
        return y;
    }
    let s = ui.max_rect();
    const W: f32 = 84.0;
    let area = Rect::from_min_size(pos2(s.left(), y + 36.0), vec2(s.width(), W + 42.0));
    if ui.is_rect_visible(area.expand(40.0)) {
        text(ui.painter(), pos2(s.left() + MARGIN, y), "Cast and crew", HEADING, TEXT, 300.0, 1);
        let x0 = s.left() + MARGIN - cx.scroll.offset(id);
        for (i, p) in people.iter().enumerate() {
            let c = pos2(x0 + i as f32 * (W + 10.0) + W / 2.0, area.top() + W / 2.0);
            let r = Rect::from_center_size(c, vec2(W - 8.0, W - 8.0));
            if !ui.is_rect_visible(r.expand(20.0)) {
                continue;
            }
            let image = p.primary_image_tag.as_ref().map(|t| ImageRef { item_id: p.id.clone(), kind: "Primary", tag: t.clone() });
            let known = image.is_some();
            picture(ui, cx, r, image, r.width() / 2.0);
            if !known {
                icon(ui.painter(), c, ph::USER, 28.0, TEXT_3, false);
            }
            centred(ui.painter(), c + vec2(0.0, W / 2.0 + 9.0), &p.name, TAB, TEXT, W + 4.0);
            let role = p.role.clone().filter(|r| !r.is_empty()).unwrap_or_else(|| p.kind.clone());
            centred(ui.painter(), c + vec2(0.0, W / 2.0 + 24.0), &role, T(11.0, 14.0, Weight::Regular), TEXT_3, W + 4.0);
        }
        cx.scroll.region(id, Axis::X, area, people.len() as f32 * (W + 10.0) - 10.0 + 2.0 * MARGIN);
    }
    area.bottom() + 22.0
}
