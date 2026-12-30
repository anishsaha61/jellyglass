//! The large cards at the top of the home page: what to continue, and what is new.
//!
//! A card is the picture's own colours (the small soft copy that also makes the wallpaper), with the
//! sharp picture on top. The picture melts away where the text is, so text is readable over any art,
//! without a blur per card.

use crate::{
    images::{cover_uv, fade, Art},
    theme::*,
    widgets::*,
    Cx,
};
use egui::{
    epaint::{RectShape, Vertex},
    pos2, vec2, Color32, Id, Mesh, Pos2, Rect, Shape, Stroke, StrokeKind, Ui, Vec2,
};
use egui_phosphor::regular as ph;
use jellyglass_app::{
    core::models::{Item, Kind},
    Home, PlayFrom, State,
};

const MOST: usize = 6;
const GAP: f32 = 12.0;
const RADIUS: f32 = 28.0;
const BUTTON: f32 = 46.0;
/// Room for the dots below the card.
pub(crate) const DOTS: f32 = 26.0;
/// Seconds a card stays, and how long after it was touched.
const DWELL: f64 = 8.0;
const REST: f64 = 14.0;

const DISPLAY: T = T(36.0, 41.0, Weight::Bold);
const KICKER: T = T(12.0, 16.0, Weight::Bold);

#[derive(Debug, PartialEq)]
pub(crate) struct Slide<'a> {
    pub item: &'a Item,
    /// Why it is here.
    pub why: String,
}

/// Alternates between what to go on with and what is new. A series counts once, whatever it is
/// there for.
pub(crate) fn pick(home: &Home) -> Vec<Slide<'_>> {
    let slide = |item, why: &str| Slide { item, why: why.to_owned() };
    // An episode stands for its series.
    let resume: Vec<_> = home.resume.iter().map(|i| slide(i, "Continue watching")).collect();
    let next: Vec<_> = home.next_up.iter().filter(|i| !resume.iter().any(|r| title_id(r.item) == title_id(i))).map(|i| slide(i, "Next up")).collect();
    let go_on = in_turn(vec![resume, next]);
    let new = |with_backdrop: bool| -> Vec<Vec<Slide>> {
        home.latest
            .iter()
            .map(|l| {
                let why = home.libraries.iter().find(|x| x.id == l.0).map_or("New".to_owned(), |x| format!("New in {}", x.name));
                l.1.iter().filter(|i| !i.user_data.played && !go_on.iter().any(|g| title_id(g.item) == title_id(i)) && (!with_backdrop || i.backdrop().is_some())).map(|i| slide(i, &why)).collect()
            })
            .collect()
    };
    let mut fresh = in_turn(new(true));
    if fresh.is_empty() {
        fresh = in_turn(new(false));
    }
    let mut seen: Vec<&str> = Vec::new();
    let mut out = in_turn(vec![go_on, fresh]);
    out.retain(|s| {
        let first = !seen.contains(&title_id(s.item));
        seen.push(title_id(s.item));
        first && art(s.item).is_some()
    });
    out.truncate(MOST);
    out
}

fn title_id(i: &Item) -> &str {
    i.series_id.as_deref().unwrap_or(&i.id)
}

/// The first of each list, then the second of each...
fn in_turn<T>(lists: Vec<Vec<T>>) -> Vec<T> {
    let mut lists: Vec<_> = lists.into_iter().map(Vec::into_iter).collect();
    let mut out = Vec::new();
    loop {
        let before = out.len();
        out.extend(lists.iter_mut().filter_map(Iterator::next));
        if out.len() == before {
            return out;
        }
    }
}

/// A film's or series' background; an episode's still only if there is none.
fn art(item: &Item) -> Option<Art> {
    item.backdrop().or_else(|| item.wide()).map(Into::into)
}

/// What the cards remember between frames.
#[derive(Default)]
pub struct Carousel {
    ids: Vec<String>,
    /// When to turn to the next card.
    due: f64,
}

/// Size of a card on this screen. `room`: height that is left between what is above and the tab bar.
pub(crate) fn size(width: f32, room: f32) -> Vec2 {
    let w = width - 2.0 * MARGIN;
    let ideal = match w {
        w if w < 520.0 => w * 1.2,
        w if w < 900.0 => w * 0.72,
        w => (w * 0.42).min(540.0),
    };
    // On a tall screen the next row shows below, so that people see that there is more.
    let peek = if room > 520.0 { 74.0 } else { 0.0 };
    vec2(w, ideal.min(room - DOTS - peek).max(230.0))
}

/// Returns the y below.
pub(crate) fn draw(ui: &Ui, cx: &mut Cx, state: &State, slides: &[Slide], y: f32, size: Vec2, id: Id) -> f32 {
    let screen = ui.max_rect();
    let n = slides.len();
    let area = Rect::from_min_size(pos2(screen.left(), y), vec2(screen.width(), size.y));
    let end = area.bottom() + if n > 1 { DOTS } else { 0.0 };
    let step = size.x + GAP;

    // Keep showing the same title when the list has changed.
    if !cx.hero.ids.iter().eq(slides.iter().map(|s| &s.item.id)) {
        let at = (cx.scroll.offset(id) / step).round().rem_euclid(cx.hero.ids.len().max(1) as f32) as usize;
        let same = cx.hero.ids.get(at).and_then(|shown| slides.iter().position(|s| s.item.id == *shown));
        cx.scroll.set_page(id, same.unwrap_or(0) as f32);
        cx.hero = Carousel { ids: slides.iter().map(|s| s.item.id.clone()).collect(), due: 0.0 };
    }
    let page = if n > 1 { cx.scroll.pages(id, area, step) } else { 0.0 };
    let current = page.round();
    let nth = |k: f32| (k as i64).rem_euclid(n as i64) as usize;
    cx.wallpaper = art(slides[nth(current)].item);

    if !ui.is_rect_visible(area) {
        cx.hero.due = 0.0;
        return end;
    }
    for k in (page.floor() as i64 - 1)..=(page.ceil() as i64 + 1) {
        let k = k as f32;
        let r = Rect::from_min_size(pos2(screen.left() + MARGIN + (k - page) * step, y), size);
        // The neighbours just show at the edges, which also has their pictures ready.
        if ui.is_rect_visible(r) && (n > 1 || k == 0.0) {
            card(ui, cx, state, &slides[nth(k)], r, k - page, id.with(k as i64));
        }
    }
    if n > 1 {
        dots(ui, pos2(screen.center().x, area.bottom() + 15.0), n, page);
        advance(ui, cx, area, page, state.nav.overlays.is_empty(), id);
    }
    end
}

/// Turns the page now and then. Between turns nothing is drawn: the next frame is ordered for when
/// the time has come. `awake`: nothing lies over the page.
fn advance(ui: &Ui, cx: &mut Cx, area: Rect, page: f32, awake: bool, id: Id) {
    let now = cx.time;
    let shown = area.intersect(ui.clip_rect()).height() / area.height();
    if !awake || shown < 0.6 {
        cx.hero.due = 0.0;
        return;
    }
    if cx.scroll.touching() {
        cx.hero.due = now + REST;
    } else if (page - page.round()).abs() > 0.001 {
        cx.hero.due = cx.hero.due.max(now + DWELL);
    } else if now > cx.hero.due + 2.5 {
        // Not late, but back from somewhere else.
        cx.hero.due = now + DWELL;
    } else if now >= cx.hero.due {
        cx.scroll.next_page(id);
        cx.hero.due = now + DWELL;
        ui.ctx().request_repaint();
    }
    ui.ctx().request_repaint_after(std::time::Duration::from_secs_f64((cx.hero.due - now).max(0.0) + 0.005));
}

fn dots(ui: &Ui, centre: Pos2, n: usize, page: f32) {
    let (d, long, space) = (6.0, 22.0, 7.0);
    let at = page.rem_euclid(n as f32);
    let mut x = centre.x - (n as f32 * d + (long - d) + (n - 1) as f32 * space) / 2.0;
    for i in 0..n {
        let away = (at - i as f32).abs();
        let on = 1.0 - away.min(n as f32 - away).min(1.0);
        let w = d + (long - d) * on;
        ui.painter().rect_filled(Rect::from_min_size(pos2(x, centre.y - d / 2.0), vec2(w, d)), d / 2.0, Color32::from_white_alpha((76.0 + 170.0 * on) as u8));
        x += w + space;
    }
}

/// `away`: how many cards from the middle of the screen.
fn card(ui: &Ui, cx: &mut Cx, state: &State, slide: &Slide, r: Rect, away: f32, id: Id) {
    let item = slide.item;
    let here = away.abs() < 0.5;
    let (tapped, k) = tap(ui, cx, r, id);

    // ---- what there is to say, and how much of it fits
    let beside = r.width() >= WIDE && r.width() / r.height() > 1.7;
    let large = r.width() >= WIDE && r.height() > 330.0;
    let pad = if large { 34.0 } else { 20.0 };
    let width = (r.width() - 2.0 * pad).min(if beside { (r.width() * 0.46).min(470.0) } else { 560.0 });
    let room = if beside { r.height() - 2.0 * pad } else { (r.height() - pad) * 0.66 };
    let p = ui.painter();

    let episode = item.kind() == Kind::Episode;
    let name = item.series_name.as_ref().filter(|_| episode).unwrap_or(&item.name);
    let logo = title(ui, cx, item, name, width, large);
    let title_h = match &logo {
        Title::Logo(_, size) => size.y,
        Title::Text(g) => g.size().y,
        Title::Pending(h) => *h,
    };
    // Episodes often have no facts but their length, which then joins the line above.
    let plain = episode && item.official_rating.is_none() && item.community_rating.is_none() && item.genres.is_empty();
    let part = episode.then(|| {
        let length = item.runtime_label().filter(|_| plain && item.progress().is_none());
        item.episode_code().into_iter().chain([item.name.clone()]).chain(length).collect::<Vec<_>>().join("  \u{00b7}  ")
    });
    let progress = item.progress().zip(item.remaining_label());
    let story = |rows| item.overview.as_deref().map(str::trim).filter(|o| rows > 0 && !o.is_empty()).map(|o| layout(p, o, BODY, Color32::from_white_alpha(205), width, rows));

    let fixed = title_h + 12.0 + if part.is_some() { 24.0 } else { 0.0 } + if plain { 5.0 } else { 26.0 } + if progress.is_some() { 24.0 } else { 0.0 } + 8.0 + BUTTON;
    let mut kicker = 24.0;
    let mut overview = None;
    for rows in [if large { 3 } else { 2 }, 2, 1, 0] {
        overview = story(rows);
        if fixed + kicker + overview.as_ref().map_or(0.0, |g| g.size().y + 8.0) <= room {
            break;
        }
    }
    if fixed + kicker > r.height() - 2.0 * pad {
        kicker = 0.0;
    }
    let total = fixed + kicker + overview.as_ref().map_or(0.0, |g| g.size().y + 8.0);
    let mut at = pos2(r.left() + pad, r.bottom() - pad - total);

    // ---- picture
    let melt = if beside { Melt::Left { from: at.x + width - 110.0, to: at.x + width + 220.0 } } else { Melt::Down { from: at.y - 120.0, to: at.y + 34.0 } };
    if let Some(art) = art(item) {
        picture_in(ui, cx, r, &art, melt, away);
    }
    let press = ((1.0 - k) / 0.035 * 16.0) as u8;
    if press > 0 {
        p.rect_filled(r, RADIUS, Color32::from_white_alpha(press));
    }
    p.rect_stroke(r, RADIUS, Stroke::new(0.8, Color32::from_white_alpha(48)), StrokeKind::Inside);

    // ---- text
    if kicker > 0.0 {
        text(p, at, &slide.why, KICKER, LIT, width, 1);
        at.y += kicker;
    }
    match logo {
        Title::Logo(texture, size) => {
            p.image(texture.0, Rect::from_min_size(at, size), Rect::from_min_max(Pos2::ZERO, pos2(1.0, 1.0)), fade(texture.1));
        }
        Title::Text(g) => {
            p.galley(at, g, TEXT);
        }
        Title::Pending(_) => {}
    }
    at.y += title_h + 12.0;
    if let Some(part) = part {
        text(p, at, &part, BODY_SEMI, TEXT, width, 1);
        at.y += 24.0;
    }
    if plain {
        at.y += 5.0;
    } else {
        facts(ui, item, at, width);
        at.y += 26.0;
    }
    if let Some(g) = overview {
        let h = g.size().y;
        p.galley(at, g, TEXT);
        at.y += h + 8.0;
    }
    if let Some((v, left)) = progress {
        let bar = (width * 0.55).min(240.0);
        progress_bar(ui, Rect::from_min_size(at + vec2(0.0, 6.0), vec2(bar, 4.0)), v);
        text(p, at + vec2(bar + 12.0, -1.0), &left, CAPTION, TEXT_2, width - bar - 12.0, 1);
        at.y += 24.0;
    }
    at.y += 8.0;

    // ---- buttons
    let label = if item.progress().is_some() { "Resume" } else { "Play" };
    let half = (width - 10.0) / 2.0;
    let w = if half < 190.0 { [half, half] } else { [button_width(ui, label, true).max(148.0), button_width(ui, "Details", true).max(132.0)] };
    let play = Rect::from_min_size(at, vec2(w[0], BUTTON));
    let details = Rect::from_min_size(at + vec2(w[0] + 10.0, 0.0), vec2(w[1], BUTTON));
    if here {
        // Names of their own, so that a test does not take them for those of a detail page.
        cx.mark(&format!("hero {name}"), Rect::from_min_max(r.min, pos2(r.right(), r.center().y)));
        cx.mark("hero play", play);
        cx.mark("hero details", details);
    }
    if state.preparing.as_ref().is_some_and(|p| p.item_id == item.id) {
        waiting(ui, play, cx.time);
    } else if quiet_button(ui, cx, play, label, Some((ph::PLAY, true)), Tone::Accent, id.with("play")) {
        return cx.play(&item.id, PlayFrom::Resume);
    }
    if quiet_button(ui, cx, details, "Details", Some((ph::INFO, false)), Tone::OnArt, id.with("details")) || tapped {
        cx.open(item);
    }
}

/// Certificate, year, length, rating, genres: as many as fit in a line.
fn facts(ui: &Ui, item: &Item, at: Pos2, width: f32) {
    let p = ui.painter();
    let (mut x, end) = (at.x, at.x + width);
    if let Some(c) = item.official_rating.as_deref().filter(|c| !c.is_empty()) {
        let g = layout(p, c, TAB, TEXT, 90.0, 1);
        let r = Rect::from_min_size(pos2(x, at.y), vec2(g.size().x + 12.0, 18.0));
        p.rect_stroke(r, 5.0, Stroke::new(1.0, Color32::from_white_alpha(120)), StrokeKind::Inside);
        p.galley(r.center() - g.size() / 2.0, g, TEXT);
        x = r.right() + 9.0;
    }
    if let Some(v) = item.community_rating.filter(|v| *v > 0.0) {
        icon(p, pos2(x + 6.0, at.y + 9.0), ph::STAR, 13.0, GOLD, true);
        x = text(p, pos2(x + 16.0, at.y), &format!("{v:.1}"), LABEL, GOLD, 60.0, 1).right() + 9.0;
    }
    let mut words: Vec<String> = Vec::new();
    if item.kind() != Kind::Episode {
        words.extend(item.production_year.map(|y| y.to_string()));
    }
    words.extend(item.runtime_label().filter(|_| item.is_playable()));
    words.extend(item.genres.iter().take(3).cloned());
    if !words.is_empty() && end - x > 30.0 {
        text(p, pos2(x, at.y), &words.join(" \u{00b7} "), LABEL, TEXT_2, end - x, 1);
    }
}

enum Title {
    /// Texture and opacity, size on screen.
    Logo((egui::TextureId, f32), Vec2),
    Text(std::sync::Arc<egui::Galley>),
    /// The logo is on its way; this much is kept free.
    Pending(f32),
}

fn title(ui: &Ui, cx: &mut Cx, item: &Item, name: &str, width: f32, large: bool) -> Title {
    let most = if large { vec2(width.min(360.0), 104.0) } else { vec2(width.min(250.0), 64.0) };
    if let Some(logo) = item.logo().map(Art::from) {
        if let Some(pic) = cx.images.get(&logo, most.x * cx.ppp) {
            let k = (most.x / pic.size.x).min(most.y / pic.size.y);
            return Title::Logo((pic.texture, pic.alpha), pic.size * k);
        }
        if !cx.images.failed(&logo, most.x * cx.ppp) {
            return Title::Pending(most.y);
        }
    }
    Title::Text(layout(ui.painter(), name, if large { DISPLAY } else { TITLE }, TEXT, width, 2))
}

/// Where the picture gives way to the text: between two x, or two y.
#[derive(Clone, Copy)]
enum Melt {
    Left { from: f32, to: f32 },
    Down { from: f32, to: f32 },
}

/// The picture of a card, with round corners, over its own soft colours.
fn picture_in(ui: &Ui, cx: &mut Cx, r: Rect, art: &Art, melt: Melt, away: f32) {
    let p = ui.painter();
    p.rect_filled(r, RADIUS, Color32::from_rgb(20, 21, 27));
    if let Some(soft) = cx.images.ambient(art) {
        let uv = Rect::from_min_max(pos2(0.04, 0.04), pos2(0.96, 0.96));
        p.add(RectShape::filled(r, RADIUS, Color32::from_gray(190).gamma_multiply(soft.alpha)).with_texture(soft.texture, uv));
    }
    // Only as large as what will be seen of it: that crops the least and needs the fewest pixels.
    let (place, ramp) = match melt {
        Melt::Left { from, to } => {
            let w = (r.height() * 16.0 / 9.0).min(r.width());
            let left = r.right() - w;
            (Rect::from_min_max(pos2(left, r.top()), r.max), [from.max(left), to.max(left + 200.0)])
        }
        Melt::Down { from, to } => (Rect::from_min_max(r.min, pos2(r.right(), to)), [from, to]),
    };
    if !place.is_positive() {
        return;
    }
    let Some(pic) = cx.images.get(art, place.width().max(place.height() * 16.0 / 9.0 * 0.8) * cx.ppp) else { return };
    // The picture moves a little slower than its card.
    let uv = cover_uv(pic.size, place.size());
    let uv = Rect::from_center_size(uv.center() + vec2(away.clamp(-1.0, 1.0) * 0.045 * uv.width(), 0.0), uv.size() * 0.91);

    let alpha = |at: Pos2| {
        let t = match melt {
            Melt::Left { .. } => (at.x - ramp[0]) / (ramp[1] - ramp[0]),
            Melt::Down { .. } => (ramp[1] - at.y) / (ramp[1] - ramp[0]),
        };
        let t = t.clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    };
    // How far the corner cuts in at this height.
    let inset = |y: f32| {
        let d = RADIUS - (y - r.top()).min(r.bottom() - y).clamp(0.0, RADIUS);
        RADIUS - (RADIUS * RADIUS - d * d).max(0.0).sqrt()
    };
    const CORNER: usize = 9;
    const STEPS: usize = 28;
    let bend = |i: usize| RADIUS * (1.0 - (i as f32 / CORNER as f32 * std::f32::consts::FRAC_PI_2).cos());
    let mut rows: Vec<f32> = (0..=CORNER).map(|i| r.top() + bend(i)).collect();
    match melt {
        Melt::Left { .. } => rows.extend((0..=CORNER).rev().map(|i| r.bottom() - bend(i))),
        Melt::Down { .. } => rows.extend((0..=STEPS).map(|i| egui::lerp(ramp[0]..=ramp[1], i as f32 / STEPS as f32)).filter(|y| *y > r.top() + RADIUS)),
    }
    let columns: Vec<f32> = match melt {
        Melt::Left { .. } => (0..=STEPS).map(|i| egui::lerp(ramp[0]..=ramp[1], i as f32 / STEPS as f32)).chain([f32::MAX]).collect(),
        Melt::Down { .. } => vec![f32::MIN, f32::MAX],
    };
    let mut mesh = Mesh::with_texture(pic.texture);
    for (j, y) in rows.iter().enumerate() {
        let (left, right) = (place.left().max(r.left() + inset(*y)), r.right() - inset(*y));
        for x in &columns {
            let pos = pos2(x.clamp(left, right), *y);
            let t = (pos - place.min) / place.size();
            mesh.vertices.push(Vertex { pos, uv: uv.lerp_inside(t), color: fade(pic.alpha * alpha(pos)) });
        }
        if j > 0 {
            let w = columns.len() as u32;
            for i in 0..w - 1 {
                let v = j as u32 * w + i;
                mesh.add_triangle(v - w, v - w + 1, v);
                mesh.add_triangle(v - w + 1, v, v + 1);
            }
        }
    }
    p.add(Shape::mesh(mesh));
}

/// Where the cards will be.
pub(crate) fn placeholder(ui: &Ui, y: f32, size: Vec2) -> f32 {
    let r = Rect::from_min_size(pos2(ui.max_rect().left() + MARGIN, y), size);
    let p = ui.painter();
    p.rect_filled(r, RADIUS, PANE);
    let at = r.left_bottom() + vec2(20.0, -20.0);
    for (x, y, w, h) in [(0.0, -BUTTON, 140.0, BUTTON), (0.0, -92.0, 230.0, 14.0), (0.0, -114.0, 180.0, 14.0), (0.0, -158.0, 200.0, 28.0)] {
        p.rect_filled(Rect::from_min_size(at + vec2(x, y), vec2(w, h)), h / 2.0, FILL);
    }
    r.bottom() + DOTS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, series: Option<&str>) -> Item {
        Item { id: id.into(), series_id: series.map(Into::into), backdrop_image_tags: vec!["b".into()], ..Default::default() }
    }

    fn ids(home: &Home) -> Vec<&str> {
        pick(home).into_iter().map(|s| s.item.id.as_str()).collect()
    }

    #[test]
    fn mixes_what_to_continue_with_what_is_new() {
        let mut seen = item("seen", None);
        seen.user_data.played = true;
        let plain = Item { id: "plain".into(), ..Default::default() };
        let home = Home {
            libraries: vec![Item { id: "films".into(), name: "Films".into(), ..Default::default() }],
            resume: vec![item("r1", None), item("r2", Some("show")), item("r3", None)],
            next_up: vec![item("n1", Some("show")), item("n2", Some("other"))],
            latest: vec![("films".into(), vec![seen, plain, item("r1", None), item("f1", None), item("f2", None)]), ("tv".into(), vec![item("show", None), item("new", None)])],
        };
        assert_eq!(ids(&home), ["r1", "f1", "n2", "new", "r2", "f2"]);
        assert!(pick(&home).iter().any(|s| s.why == "New in Films"));
        assert!(pick(&Home::default()).is_empty());
    }

    #[test]
    fn fits_every_screen() {
        for (w, room) in [(412.0, 760.0), (360.0, 560.0), (915.0, 270.0), (800.0, 1100.0), (1280.0, 640.0), (320.0, 200.0)] {
            let s = size(w, room);
            assert!(s.x < w && s.y >= 230.0 && s.y <= f32::max(230.0, room - DOTS), "{w} {room} {s:?}");
        }
    }
}
