//! Interactive search: every release the indexers know, and one tap to take it.

use super::requests::trouble;
use crate::{theme::*, widgets::*, Cx};
use egui::{pos2, vec2, Color32, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{
    arr::{
        format,
        releases::{matches_other_filters, needs_confirm, resolutions_in, visible, warning_reasons, Filters, ResolutionFilter, SortKey},
        ActionState, Protocol, Release, ReleaseTarget,
    },
    ArrAction, Msg, Overlay, State,
};

#[derive(Default)]
pub struct Releases {
    of: Option<ReleaseTarget>,
    filters: Filters,
    sort: SortKey,
}

const ROW: f32 = 112.0;

impl Releases {
    pub(crate) fn draw(&mut self, ui: &Ui, cx: &mut Cx, s: &State, target: ReleaseTarget, title: &str, top: f32) -> f32 {
        if self.of != Some(target) {
            *self = Self { of: Some(target), ..Default::default() };
        }
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let mut y = top + cx.insets.top + 78.0;
        y = text(ui.painter(), pos2(left, y), title, TITLE, TEXT, w, 2).bottom() + 14.0;
        let Some((_, load)) = s.requests.releases.as_ref().filter(|(t, _)| *t == target) else { return y };
        y = trouble(ui, y, target.service(), load);
        let Some(all) = &load.value else {
            if load.error.is_none() {
                spinner(ui, pos2(screen.center().x, y + 60.0), cx.time);
                centred(ui.painter(), pos2(screen.center().x, y + 100.0), "Asking your indexers. This can take a minute.", BODY, TEXT_2, w);
                return y + 140.0;
            }
            let r = Rect::from_min_size(pos2(left, y), vec2(120.0, 44.0));
            if button(ui, cx, r, "Try again", None, Look::Secondary, cx.page.with("again")) {
                cx.send(Msg::FindReleases { target, title: title.to_owned() });
            }
            return y + 60.0;
        };
        if all.is_empty() {
            return note(ui, y, "Your indexers have no releases for this.");
        }

        let sorts = SortKey::ALL.map(SortKey::label);
        let (below, chosen) = choices(ui, cx, y, &sorts, SortKey::ALL.iter().position(|k| *k == self.sort), cx.page.with("sort"));
        if let Some(i) = chosen {
            self.sort = SortKey::ALL[i];
        }
        y = below + 12.0;
        let (known, other) = resolutions_in(all);
        if known.len() + usize::from(other) > 1 {
            let mut options = vec![(ResolutionFilter::Any, "Any resolution".to_owned())];
            options.extend(known.iter().map(|r| (ResolutionFilter::Only(*r), format!("{r}p"))));
            options.extend(other.then(|| (ResolutionFilter::Other, "Unknown".to_owned())));
            let labels: Vec<&String> = options.iter().map(|o| &o.1).collect();
            let (below, chosen) = choices(ui, cx, y, &labels, options.iter().position(|o| o.0 == self.filters.resolution), cx.page.with("resolution"));
            if let Some(i) = chosen {
                self.filters.resolution = options[i].0;
            }
            y = below + 6.0;
        }
        let rejected = all.iter().filter(|r| r.rejected && matches_other_filters(r, &self.filters)).count();
        if rejected > 0 {
            let r = Rect::from_min_size(pos2(left, y), vec2(w, SWITCH_ROW));
            if switch(ui, cx, r, &format!("Hide {rejected} rejected"), self.filters.hide_rejected, cx.page.with("rejected")) {
                self.filters.hide_rejected = !self.filters.hide_rejected;
            }
            y = r.bottom();
        }
        y += 12.0;
        let list = visible(all, &self.filters, self.sort);
        if list.is_empty() {
            return note(ui, y, "No release matches these filters.");
        }
        for r in list {
            row(ui, cx, s, target, all, r, y);
            y += ROW;
        }
        y
    }
}

fn row(ui: &Ui, cx: &mut Cx, s: &State, target: ReleaseTarget, all: &[Release], r: &Release, y: f32) {
    let screen = ui.max_rect();
    let card = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, ROW - 10.0));
    if !ui.is_rect_visible(card) {
        return;
    }
    let service = target.service();
    ui.painter().rect_filled(card, 16.0, FILL);
    let (x, w) = (card.left() + 14.0, card.width() - 82.0);
    let t = text(ui.painter(), pos2(x, card.top() + 10.0), &r.title, LABEL, if r.rejected { TEXT_2 } else { TEXT }, w, 2);
    let mut facts: Vec<String> = Vec::new();
    facts.extend(r.quality.clone());
    facts.extend(r.size.map(format::bytes));
    facts.extend(r.age_minutes.map(format::age));
    let f = text(ui.painter(), pos2(x, t.bottom() + 2.0), &facts.join(" \u{00b7} "), CAPTION, TEXT_2, w, 1);
    let mut source: Vec<String> = r.indexer.iter().cloned().collect();
    match r.protocol {
        Protocol::Torrent => source.push(format!("{} seeders", r.seeders.unwrap_or(0))),
        Protocol::Usenet => source.push("Usenet".into()),
        Protocol::Unknown => {}
    }
    if let Some(n) = r.custom_format_score.filter(|n| *n != 0) {
        source.push(format!("score {n:+}"));
    }
    let i = text(ui.painter(), pos2(x, f.bottom()), &source.join(" \u{00b7} "), CAPTION, TEXT_3, w, 1);
    if let Some(why) = warning_reasons(r, service).first() {
        if i.bottom() + 15.0 <= card.bottom() {
            text(ui.painter(), pos2(x, i.bottom()), why, CAPTION, GOLD, w, 1);
        }
    }

    let c = pos2(card.right() - 34.0, card.center().y);
    let action = ArrAction::Grab(Box::new(r.clone()));
    let state = s.requests.sent.state(&action.key(service));
    match state {
        Some(ActionState::Pending) => spinner(ui, c, cx.time),
        Some(ActionState::Sent) => {
            ui.painter().circle_filled(c, 18.0, ACCENT.gamma_multiply(0.28));
            icon(ui.painter(), c, ph::CHECK, 18.0, ACCENT, false);
        }
        _ => {
            let ink = match state {
                Some(ActionState::Failed(_)) => DANGER,
                _ if needs_confirm(r) => GOLD,
                _ => Color32::WHITE,
            };
            if icon_button(ui, cx, c, &format!("grab {}", r.title), ph::DOWNLOAD_SIMPLE, ink, cx.page.with(("grab", r.index))) {
                match all.iter().position(|o| o.index == r.index).filter(|_| needs_confirm(r)) {
                    Some(index) => cx.send(Msg::Show(Overlay::ConfirmGrab { index })),
                    None => cx.send(Msg::Arr(service, action)),
                }
            }
        }
    }
}
