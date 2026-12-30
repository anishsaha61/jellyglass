use super::Load;
use crate::{chrome, scroll::Axis, theme::*, widgets::*, Action, Cx};
use egui::{pos2, vec2, Color32, Context, Id, Rect, Sense, Stroke, StrokeKind, Ui};
use egui_phosphor::regular as ph;
use jellyglass_core::{
    models::{ImageRef, Item, Kind},
    playback::PlayOptions,
    Error,
};
use std::collections::HashMap;

pub struct Detail {
    /// What the list knew; shown until the full item arrives.
    pub seed: Item,
    pub item: Load<Item>,
    pub seasons: Load<Vec<Item>>,
    pub season: usize,
    want_season: Option<String>,
    pub episodes: HashMap<String, Load<Vec<Item>>>,
    pub next_up: Option<Item>,
    pub members: Vec<Item>,
    pub similar: Vec<Item>,
    expanded: bool,
    /// The selected season must be fetched (again).
    stale: bool,
}

impl Detail {
    pub fn new(seed: Item, season: Option<String>) -> Self {
        Self {
            seed,
            item: Load::default(),
            seasons: Load::default(),
            season: 0,
            want_season: season,
            episodes: HashMap::new(),
            next_up: None,
            members: Vec::new(),
            similar: Vec::new(),
            expanded: false,
            stale: false,
        }
    }

    pub fn receive_seasons(&mut self, r: Result<(Vec<Item>, Vec<Item>), Error>) {
        match r {
            Ok((next, seasons)) => {
                self.next_up = next.into_iter().next();
                self.seasons.finish(Ok(seasons));
                self.season = self.pick_season();
                // Played marks may have changed; the selected season is asked for again while drawing.
                self.episodes.values_mut().for_each(|l| l.loading = false);
                self.stale = true;
            }
            Err(e) => self.seasons.finish(Err(e)),
        }
    }

    /// The asked-for season, else the current choice, else the one being watched, else the first
    /// that is not Specials.
    fn pick_season(&mut self) -> usize {
        let Some(seasons) = &self.seasons.value else { return 0 };
        let by_id = |id: Option<&String>| id.and_then(|id| seasons.iter().position(|s| s.id == *id));
        if let Some(i) = by_id(self.want_season.take().as_ref()) {
            return i;
        }
        if !self.episodes.is_empty() {
            return self.season.min(seasons.len().saturating_sub(1));
        }
        by_id(self.next_up.as_ref().and_then(|n| n.season_id.as_ref())).or_else(|| seasons.iter().position(|s| s.index_number != Some(0))).unwrap_or(0)
    }

    pub fn mark(&mut self, id: &str, played: bool) {
        let all = [Some(&mut self.seed), self.item.value.as_mut()].into_iter().flatten().chain(self.episodes.values_mut().filter_map(|l| l.value.as_mut()).flatten());
        for i in all.filter(|i| i.id == id) {
            i.user_data.played = played;
            i.user_data.playback_position_ticks = 0;
        }
    }

    fn item(&self) -> &Item {
        self.item.value.as_ref().unwrap_or(&self.seed)
    }

    fn art(item: &Item) -> Option<ImageRef> {
        if item.kind() == Kind::Episode { item.wide() } else { item.backdrop().or_else(|| item.poster()) }
    }

    /// 0 while the artwork is open, 1 once the page has scrolled past the title.
    fn collapse(screen: Rect, cx: &Cx, offset: f32) -> f32 {
        let title_bottom = hero_height(screen) - 50.0;
        ((offset - (title_bottom - cx.insets.top - chrome::HEADER)) / 40.0).clamp(0.0, 1.0)
    }

    pub fn draw(&mut self, ui: &Ui, cx: &mut Cx, top: f32, id: Id) -> f32 {
        let end = self.draw_page(ui, cx, top, id);
        let s = ui.max_rect();
        let t = Self::collapse(s, cx, cx.scroll.offset(id));
        if t > 0.0 {
            let height = cx.insets.top + chrome::HEADER;
            let full = Rect::from_min_size(s.min, vec2(s.width(), hero_height(s)));
            collapsed_hero(ui, cx, full, height, Self::art(self.item()).as_ref(), t);
            // Buttons that have scrolled under the band must not react.
            ui.interact(Rect::from_min_size(s.min, vec2(s.width(), height)), id.with("header"), Sense::click());
        }
        end
    }

    pub fn draw_chrome(&self, ctx: &Context, cx: &Cx, id: Id) {
        let t = Self::collapse(ctx.content_rect(), cx, cx.scroll.offset(id));
        chrome::title_capsule(ctx, cx, &self.item().name, t);
    }

    fn draw_page(&mut self, ui: &Ui, cx: &mut Cx, top: f32, id: Id) -> f32 {
        let s = ui.max_rect();
        let full = self.item.value.is_some();
        let item = self.item.value.clone().unwrap_or_else(|| self.seed.clone());
        let left = s.left() + MARGIN;
        let width = s.width() - 2.0 * MARGIN;
        cx.wallpaper = item.poster().or_else(|| item.backdrop());

        // Artwork: moves slower than the page, grows when pulled.
        let hero_h = hero_height(s);
        let off = cx.scroll.offset(id);
        if let Some(art) = Self::art(&item) {
            let stretch = (-off).max(0.0);
            let y = if off > 0.0 { s.top() - off * 0.55 } else { s.top() };
            hero(ui, cx, Rect::from_min_size(pos2(s.left() - stretch / 2.0, y), vec2(s.width() + stretch, hero_h + stretch)), &art);
        }

        let mut y = top + hero_h - 86.0;
        if let (Kind::Episode, Some(series)) = (item.kind(), &item.series_name) {
            let r = text(ui.painter(), pos2(left, y - 26.0), &format!("{series}  \u{203a}"), BODY_SEMI, ACCENT, width, 1);
            if tap(ui, cx, r.expand(10.0), id.with("series")).0 {
                if let Some(sid) = &item.series_id {
                    cx.act(Action::OpenSeries(sid.clone(), item.season_id.clone()));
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
        let target = if item.kind() == Kind::Series { self.next_up.clone() } else { item.is_playable().then(|| item.clone()) };
        if let Some(t) = target {
            let resume = t.progress().is_some();
            let mut label = if resume { "Resume".to_string() } else { "Play".to_string() };
            if item.kind() == Kind::Series {
                label = format!("{label} {}", t.episode_code().unwrap_or_default());
            }
            let w = button_width(ui, &label, true).max(128.0);
            if button(ui, cx, Rect::from_min_size(pos2(left, y), vec2(w, 48.0)), &label, Some((ph::PLAY, true)), Look::Primary, id.with("play")) {
                cx.act(Action::Play(t.id.clone(), PlayOptions::default()));
            }
            let mut bx = left + w + 10.0;
            if resume {
                let w = button_width(ui, "Start over", false);
                if button(ui, cx, Rect::from_min_size(pos2(bx, y), vec2(w, 48.0)), "Start over", None, Look::Secondary, id.with("restart")) {
                    cx.act(Action::Play(t.id.clone(), PlayOptions { start_ms: Some(0), ..Default::default() }));
                }
                bx += w + 10.0;
            }
            if item.is_playable() {
                let played = item.user_data.played;
                let r = Rect::from_min_size(pos2(bx, y), vec2(48.0, 48.0));
                let (tapped, k) = tap(ui, cx, r, id.with("played"));
                let c = r.center();
                ui.painter().circle_filled(c, 24.0 * k, if played { ACCENT.gamma_multiply(0.28) } else { Color32::from_white_alpha(34) });
                ui.painter().circle_stroke(c, 23.6 * k, Stroke::new(0.7, Color32::from_white_alpha(46)));
                icon(ui.painter(), c, ph::CHECK, 20.0, if played { ACCENT } else { TEXT }, false);
                if tapped {
                    cx.act(Action::SetPlayed(item.id.clone(), !played));
                }
            }
            y += 60.0;
            if let (Some(p), Some(rest)) = (t.progress(), t.remaining_label()) {
                let bar = (width * 0.5).min(220.0);
                progress_bar(ui, Rect::from_min_size(pos2(left, y + 6.0), vec2(bar, 4.0)), p);
                text(ui.painter(), pos2(left + bar + 10.0, y - 1.0), &rest, CAPTION, TEXT_2, 140.0, 1);
                y += 24.0;
            }
        }

        if !full {
            if let Some(e) = &self.item.error {
                return failure(ui, cx, y + 10.0, e);
            }
            spinner(ui, pos2(s.center().x, y + 60.0), cx.time);
            return y + 120.0;
        }

        // Story
        y += 6.0;
        if let Some(t) = item.taglines.first().filter(|t| !t.is_empty()) {
            y = text(ui.painter(), pos2(left, y), t, BODY_SEMI, TEXT, width, 2).bottom() + 6.0;
        }
        if let Some(o) = item.overview.as_deref().filter(|o| !o.is_empty()) {
            let r = text(ui.painter(), pos2(left, y), o, BODY, TEXT_2, width, if self.expanded { 60 } else { 4 });
            if tap(ui, cx, r, id.with("overview")).0 {
                self.expanded = !self.expanded;
                ui.ctx().request_repaint();
            }
            y = r.bottom() + 10.0;
        }
        if !item.genres.is_empty() {
            y = text(ui.painter(), pos2(left, y), &item.genres.join(", "), CAPTION, TEXT_3, width, 2).bottom() + 10.0;
        }
        y += 12.0;

        if item.kind() == Kind::Series {
            y = self.draw_episodes(ui, cx, y, id);
        }
        if !self.members.is_empty() {
            y = row(ui, cx, y, "In this collection", &self.members, false, id.with("members"));
        }
        y = cast(ui, cx, y, &item, id.with("cast"));
        if !self.similar.is_empty() {
            y = row(ui, cx, y, "More like this", &self.similar, false, id.with("similar"));
        }
        y
    }

    fn draw_episodes(&mut self, ui: &Ui, cx: &mut Cx, mut y: f32, id: Id) -> f32 {
        let s = ui.max_rect();
        let left = s.left() + MARGIN;
        let Some(seasons) = &self.seasons.value else {
            return match &self.seasons.error {
                Some(e) => failure(ui, cx, y, e),
                None => y,
            };
        };
        // Season chips
        let row_id = id.with("seasons");
        let mut x = left - cx.scroll.offset(row_id);
        let start = x;
        for (i, season) in seasons.iter().enumerate() {
            let on = i == self.season;
            let ink = if on { ON_ACCENT } else { TEXT };
            let g = layout(ui.painter(), &season.name, LABEL, ink, 220.0, 1);
            let r = Rect::from_min_size(pos2(x, y), vec2(g.size().x + 30.0, 40.0));
            let (tapped, k) = tap(ui, cx, r, row_id.with(i));
            let shape = scaled(r, k);
            ui.painter().rect_filled(shape, 20.0, Color32::from_white_alpha(if on { 225 } else { 30 }));
            if !on {
                ui.painter().rect_stroke(shape, 20.0, Stroke::new(0.7, Color32::from_white_alpha(46)), StrokeKind::Inside);
            }
            ui.painter().galley(r.center() - g.size() / 2.0, g, ink);
            if tapped && !on {
                cx.act(Action::Season(i));
            }
            x = r.right() + 8.0;
        }
        cx.scroll.region(row_id, Axis::X, Rect::from_min_size(pos2(s.left(), y), vec2(s.width(), 40.0)), x - start + 2.0 * MARGIN - 8.0);
        y += 56.0;
        if std::mem::take(&mut self.stale) {
            cx.act(Action::Season(self.season));
        }

        let list = seasons.get(self.season).and_then(|s| self.episodes.get(&s.id));
        let Some(episodes) = list.and_then(|l| l.value.as_ref()) else {
            if let Some(e) = list.and_then(|l| l.error.as_ref()) {
                return failure(ui, cx, y, e);
            }
            spinner(ui, pos2(s.center().x, y + 30.0), cx.time);
            return y + 300.0;
        };
        for e in episodes {
            y = episode_row(ui, cx, y, e, id.with(&e.id)) + 14.0;
        }
        y + 14.0
    }
}

fn hero_height(screen: Rect) -> f32 {
    (screen.width() * 1.05).min(screen.height() * 0.56)
}

pub fn episode_row(ui: &Ui, cx: &mut Cx, y: f32, e: &Item, id: Id) -> f32 {
    let s = ui.max_rect();
    let left = s.left() + MARGIN;
    let (w, h) = (132.0, 74.0);
    let r = Rect::from_min_size(pos2(left, y), vec2(s.width() - 2.0 * MARGIN, h));
    if ui.is_rect_visible(r) {
        let (tapped, _) = tap(ui, cx, r, id);
        let art = Rect::from_min_size(r.min, vec2(w, h));
        let (play, k) = tap(ui, cx, art, id.with("play"));
        let art = scaled(art, k);
        picture(ui, cx, art, e.wide().as_ref(), 11.0);
        ui.painter().circle_filled(art.center(), 15.0, Color32::from_black_alpha(120));
        icon(ui.painter(), art.center() + vec2(1.0, 0.0), if e.user_data.played { ph::CHECK } else { ph::PLAY }, 13.0, TEXT, !e.user_data.played);
        if let Some(p) = e.progress() {
            progress_bar(ui, Rect::from_min_max(art.left_bottom() + vec2(8.0, -9.0), art.right_bottom() + vec2(-8.0, -6.0)), p);
        }
        let (x, tw) = (left + w + 13.0, r.width() - w - 13.0);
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
            cx.act(Action::Play(e.id.clone(), PlayOptions::default()));
        } else if tapped {
            cx.act(Action::Open(e.clone()));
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
            picture(ui, cx, r, image.as_ref(), r.width() / 2.0);
            if image.is_none() {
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
