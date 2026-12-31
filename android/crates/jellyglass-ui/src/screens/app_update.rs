//! A new version of the app: a panel that floats above the tab bar without blocking anything, the
//! same panel in Settings, and a page with all the notes.

use crate::{
    chrome::{float, BAR_SPACE},
    gpu::{glass, Glass},
    now,
    theme::*,
    widgets::*,
    words::{self, Line},
    Cx,
};
use egui::{pos2, vec2, Context, LayerId, Order, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{arr::format::bytes, downloads::Status, updates::Release, Msg, Overlay, State, UpdateCmd, UpdateStage};

/// What the panel says and offers in the current state.
struct Panel {
    title: String,
    body: String,
    bad: bool,
    progress: Option<f32>,
    /// Side by side, the main one first.
    buttons: Vec<(&'static str, Tone, UpdateCmd)>,
    /// Small ones below.
    skip: bool,
    notes: bool,
}

/// Like `LABEL`, but there can be several lines of it.
const SMALL: T = T(13.5, 19.0, Weight::Regular);
const PAD: f32 = 20.0;
const BUTTON: f32 = 46.0;
const LINKS: f32 = 44.0;
const BAR: f32 = 16.0;

fn panel(s: &State, r: &Release) -> Panel {
    let u = &s.app_update;
    let title = format!("Jellyglass {} is available", r.version);
    let later = ("Later", Tone::Clear, UpdateCmd::Later(now()));
    let base = Panel { title, body: String::new(), bad: false, progress: None, buttons: vec![], skip: false, notes: true };
    match &u.stage {
        UpdateStage::Idle => Panel { body: words::notes_preview(&r.notes), buttons: vec![("Update", Tone::Accent, UpdateCmd::Start), later], skip: true, ..base },
        UpdateStage::Downloading { done } if *done >= r.size => {
            Panel { title: "Checking the update\u{2026}".into(), progress: Some(1.0), buttons: vec![("Cancel", Tone::Clear, UpdateCmd::Cancel)], ..base }
        }
        UpdateStage::Downloading { done } => Panel {
            title: format!("Downloading Jellyglass {}", r.version),
            body: format!("{} of {}", bytes(*done), bytes(r.size)),
            progress: Some(*done as f32 / r.size.max(1) as f32),
            buttons: vec![("Hide", Tone::Clear, UpdateCmd::Hide), ("Cancel", Tone::Clear, UpdateCmd::Cancel)],
            ..base
        },
        UpdateStage::Ready => {
            let active = s.downloads.jobs.iter().any(|j| matches!(j.status, Status::Running | Status::Queued));
            let also = if active { " Running downloads go on when you open it again." } else { "" };
            Panel {
                title: format!("Jellyglass {} is ready", r.version),
                body: format!("Installing closes the app. Your sign-in and downloads stay.{also}"),
                buttons: vec![("Install", Tone::Accent, UpdateCmd::Install), later],
                ..base
            }
        }
        UpdateStage::NeedsPermission => Panel {
            title: "Android needs your permission".into(),
            body: "Allow Jellyglass to install apps, then come back here. Android may close the app when you do; just open it again.".into(),
            buttons: vec![("Open settings", Tone::Accent, UpdateCmd::OpenPermission), later],
            notes: false,
            ..base
        },
        UpdateStage::Installing => Panel {
            title: format!("Installing Jellyglass {}", r.version),
            body: "Android may ask you to confirm. The app closes; open it again afterwards.".into(),
            buttons: vec![("Cancel", Tone::Clear, UpdateCmd::Cancel)],
            notes: false,
            ..base
        },
        UpdateStage::Failed(e) => {
            Panel { title: "The update didn't work".into(), body: e.message.clone(), bad: true, buttons: vec![("Try again", Tone::Accent, UpdateCmd::Start), later], skip: true, ..base }
        }
    }
}

impl Panel {
    /// Where the panel is part of a page.
    fn in_page(mut self) -> Self {
        self.buttons.retain(|b| b.2 != UpdateCmd::Hide);
        self
    }

    fn body(&self, p: &egui::Painter, w: f32) -> std::sync::Arc<egui::Galley> {
        let ink = if self.bad { DANGER } else { TEXT_2 };
        layout(p, &self.body, SMALL, ink, w, 5)
    }

    fn height(&self, p: &egui::Painter, w: f32) -> f32 {
        let body = if self.body.is_empty() { 0.0 } else { self.body(p, w).size().y + 6.0 };
        let links = if self.skip || self.notes { LINKS } else { 0.0 };
        25.0 + 6.0 + body + self.progress.map_or(0.0, |_| BAR) + 8.0 + BUTTON + links
    }

    fn draw(&self, ui: &Ui, cx: &mut Cx, at: Rect) {
        let id = egui::Id::unique(("app-update", ui.layer_id()));
        let mut y = text(ui.painter(), at.min, &self.title, HEADING, TEXT, at.width(), 1).bottom() + 6.0;
        cx.mark(&self.title, Rect::from_min_size(at.min, vec2(at.width(), 25.0)));
        if !self.body.is_empty() {
            let g = self.body(ui.painter(), at.width());
            let r = Rect::from_min_size(pos2(at.left(), y), g.size());
            cx.mark(&self.body, r);
            y = r.bottom() + 6.0;
            ui.painter().galley(r.min, g, TEXT_2);
        }
        if let Some(v) = self.progress {
            progress_bar(ui, Rect::from_min_size(pos2(at.left(), y + 5.0), vec2(at.width(), 4.0)), v);
            y += BAR;
        }
        y += 8.0;
        let n = self.buttons.len() as f32;
        let w = (at.width() - 10.0 * (n - 1.0)) / n;
        for (i, (label, tone, cmd)) in self.buttons.iter().enumerate() {
            let r = Rect::from_min_size(pos2(at.left() + i as f32 * (w + 10.0), y), vec2(w, BUTTON));
            if button(ui, cx, r, label, None, *tone, id.with(label)) {
                cx.send(Msg::AppUpdate(*cmd));
            }
        }
        y += BUTTON;
        let mut x = at.left();
        let mut small = |cx: &mut Cx, label: &str| {
            let w = link_width(ui, label);
            let tapped = link(ui, cx, pos2(x + w / 2.0, y + LINKS / 2.0 + 4.0), label, Tone::Clear, id.with(label));
            x += w + 10.0;
            tapped
        };
        if self.notes && small(cx, "What's new") {
            cx.send(Msg::Show(Overlay::AppUpdate));
        }
        if self.skip && small(cx, "Skip this version") {
            cx.send(Msg::AppUpdate(UpdateCmd::Skip));
        }
    }
}

/// Above the tab bar, on every screen. What is behind it stays usable.
pub(crate) fn prompt(ctx: &Context, cx: &mut Cx, s: &State, tab_bar: bool) {
    let Some(r) = s.app_update.offer().filter(|_| s.app_update.prompt) else { return };
    let (screen, mut panel) = (ctx.content_rect(), panel(s, r));
    if s.account.is_none() {
        panel.notes = false; // the sign-in screen has no pages above it
    }
    let width = (screen.width() - 2.0 * MARGIN).min(440.0);
    let height = panel.height(&ctx.layer_painter(LayerId::background()), width - 2.0 * PAD) + 2.0 * PAD - 6.0;
    let bottom = screen.bottom() - cx.insets.bottom.max(8.0) - if tab_bar { BAR_SPACE - 8.0 } else { 10.0 };
    let rect = Rect::from_min_size(pos2(screen.center().x - width / 2.0, bottom - height), vec2(width, height));
    float(ctx, "app-update", rect, Order::Foreground, |ui| {
        glass(ui.painter(), rect, Glass { radius: 28.0, ..Glass::SHEET });
        panel.draw(ui, cx, Rect::from_min_max(rect.min + vec2(PAD, PAD - 2.0), rect.max - vec2(PAD, 0.0)));
    });
}

/// In Settings. Returns the y below.
pub(crate) fn section(ui: &Ui, cx: &mut Cx, s: &State, mut y: f32) -> f32 {
    let u = &s.app_update;
    if u.installed.is_none() {
        return y;
    }
    let screen = ui.max_rect();
    let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
    text(ui.painter(), pos2(left, y), "App updates", HEADING, TEXT, w, 1);
    y += 34.0;
    if let Some(why) = u.unavailable {
        icon(ui.painter(), pos2(left + 9.0, y + 10.0), ph::WARNING, 18.0, GOLD, false);
        let r = text(ui.painter(), pos2(left + 26.0, y), words::no_updates(why), SMALL, TEXT_2, w - 26.0, 8);
        cx.mark("no self-update", r);
        return r.bottom() + 28.0;
    }
    if let Some(r) = u.offer() {
        let panel = panel(s, r).in_page();
        let inner = w - 2.0 * PAD;
        let h = panel.height(ui.painter(), inner) + 2.0 * PAD - 6.0;
        let card = Rect::from_min_size(pos2(left, y), vec2(w, h));
        pane(ui, card, 24.0);
        panel.draw(ui, cx, Rect::from_min_max(card.min + vec2(PAD, PAD - 2.0), card.max - vec2(PAD, 0.0)));
        y = card.bottom() + 12.0;
    }
    let (line, bad) = words::update_check(u, now());
    if !line.is_empty() {
        let r = text(ui.painter(), pos2(left + 2.0, y), &line, LABEL, if bad { DANGER } else { TEXT_2 }, w - 4.0, 4);
        cx.mark(&line, r);
        y = r.bottom() + 10.0;
    }
    let r = Rect::from_min_size(pos2(left, y), vec2(w, 48.0));
    if u.check.refreshing {
        waiting(ui, r, cx.time);
    } else if button(ui, cx, r, "Check for updates", None, Tone::Clear, cx.page.with("check-updates")) {
        cx.send(Msg::AppUpdate(UpdateCmd::Check));
    }
    r.bottom() + 28.0
}

/// The page with the notes.
pub(crate) fn draw(ui: &Ui, cx: &mut Cx, s: &State, top: f32) -> f32 {
    let screen = ui.max_rect();
    let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
    let mut y = top + cx.insets.top + 78.0;
    let Some(r) = s.app_update.offer() else { return note(ui, y, "You have the newest version.") };
    y = text(ui.painter(), pos2(left, y), &format!("Jellyglass {}", r.version), TITLE, TEXT, w, 1).bottom() + 4.0;
    let have = s.app_update.installed.as_ref().map_or("", |i| i.version_name.as_str());
    y = text(ui.painter(), pos2(left, y), &format!("{} \u{00b7} you have {have}", bytes(r.size)), LABEL, TEXT_2, w, 1).bottom() + 16.0;
    let mut panel = panel(s, r).in_page();
    panel.notes = false;
    if s.app_update.stage == UpdateStage::Idle {
        panel.body.clear(); // all of it follows below
    }
    let h = panel.height(ui.painter(), w - 2.0 * PAD) + 2.0 * PAD - 6.0;
    let card = Rect::from_min_size(pos2(left, y), vec2(w, h));
    pane(ui, card, 24.0);
    panel.draw(ui, cx, Rect::from_min_max(card.min + vec2(PAD, PAD - 2.0), card.max - vec2(PAD, 0.0)));
    y = card.bottom() + 24.0;
    let lines = words::notes(&r.notes);
    if lines.is_empty() {
        return note(ui, y, "This version came without notes.");
    }
    for line in lines {
        y = match line {
            Line::Heading(t) => text(ui.painter(), pos2(left, y + 6.0), &t, HEADING, TEXT, w, 2).bottom() + 8.0,
            Line::Bullet(t) => {
                text(ui.painter(), pos2(left + 4.0, y), "\u{2022}", BODY, ACCENT, 12.0, 1);
                text(ui.painter(), pos2(left + 18.0, y), &t, BODY, TEXT_2, w - 18.0, 40).bottom() + 6.0
            }
            Line::Text(t) => text(ui.painter(), pos2(left, y), &t, BODY, TEXT_2, w, 40).bottom() + 8.0,
        };
    }
    y + 10.0
}
