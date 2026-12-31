//! Everything that floats on glass: tab bar, header buttons, menus, dialogs, toasts.

use crate::{
    gpu::{glass, pressed, Glass},
    theme::*,
    widgets::{button, over, switch, tap, Tone, SWITCH_ROW},
    Act, Cx, Menu,
};
use egui::{pos2, vec2, Align2, Area, Color32, Context, Id, LayerId, Mesh, Order, Pos2, Rect, Sense, Shape, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{arr::releases::warning_reasons, qbit::Action as TorrentAction, ArrAction, DownloadCmd, Msg, Overlay, Route, Sort, State, Tab};

/// Space the tab bar takes at the bottom, above the system inset.
pub const BAR_SPACE: f32 = 86.0;
const BAR_HEIGHT: f32 = 62.0;

const TABS: [(Tab, &str, &str); 5] = [
    (Tab::Home, "Home", ph::HOUSE),
    (Tab::Search, "Search", ph::MAGNIFYING_GLASS),
    (Tab::Requests, "Requests", ph::STACK_PLUS),
    (Tab::Downloads, "Downloads", ph::DOWNLOAD_SIMPLE),
    (Tab::Settings, "Settings", ph::GEAR_SIX),
];

/// A floating layer. It takes the touches that land on `rect`.
pub fn float(ctx: &Context, id: &str, rect: Rect, order: Order, draw: impl FnOnce(&mut Ui)) {
    Area::new(Id::unique(id)).order(order).fixed_pos(rect.min).constrain(false).movable(false).fade_in(false).sizing_pass(false).show(ctx, |ui| {
        ui.set_clip_rect(ctx.content_rect());
        ui.allocate_rect(rect, Sense::click());
        draw(ui);
    });
}

fn gradient(ui: &Ui, rect: Rect, top: Color32, bottom: Color32) {
    let mut m = Mesh::default();
    for (p, c) in [(rect.left_top(), top), (rect.right_top(), top), (rect.left_bottom(), bottom), (rect.right_bottom(), bottom)] {
        m.colored_vertex(p, c);
    }
    m.add_triangle(0, 1, 2);
    m.add_triangle(1, 2, 3);
    over(ui).add(Shape::mesh(m));
}

/// Darken the page, controls included, behind the status bar and the tab bar, so both stay readable
/// over bright art.
pub fn scrims(ui: &Ui, cx: &Cx) {
    let s = ui.max_rect();
    let dark = Color32::from_black_alpha;
    gradient(ui, Rect::from_min_max(s.min, pos2(s.right(), s.top() + cx.insets.top + 26.0)), dark(130), dark(0));
    gradient(ui, Rect::from_min_max(pos2(s.left(), s.bottom() - cx.insets.bottom - 96.0), s.max), dark(0), dark(165));
}

#[derive(Default)]
pub struct TabBar {
    /// Position of the selection bead in tabs, and its speed.
    x: Option<f32>,
    v: f32,
}

impl TabBar {
    pub fn draw(&mut self, ctx: &Context, cx: &mut Cx, tab: Tab, at_root: bool) {
        let selected = TABS.iter().position(|t| t.0 == tab).unwrap_or(0);
        let s = ctx.content_rect();
        let width = (s.width() - 2.0 * 18.0).min(440.0);
        let rect = Rect::from_center_size(pos2(s.center().x, s.bottom() - cx.insets.bottom.max(8.0) - 6.0 - BAR_HEIGHT / 2.0), vec2(width, BAR_HEIGHT));

        // Slightly bouncy spring, integrated in small steps.
        let target = selected as f32;
        let x = self.x.get_or_insert(target);
        let steps = (cx.dt / 0.004).ceil().max(1.0);
        let h = cx.dt / steps;
        for _ in 0..steps as u32 {
            self.v += ((target - *x) * 420.0 - self.v * 31.0) * h;
            *x += self.v * h;
        }
        if (target - *x).abs() < 0.002 && self.v.abs() < 0.02 {
            (*x, self.v) = (target, 0.0);
        } else {
            ctx.request_repaint();
        }
        let (x, v) = (*x, self.v);

        float(ctx, "tabs", rect, Order::Foreground, |ui| {
            glass(ui.painter(), rect, Glass::BAR);
            let inner = rect.shrink(4.0);
            let cell = inner.width() / TABS.len() as f32;
            // The bead stretches along its motion and thins a little, like a drop.
            let stretch = (v.abs() * 0.035).min(0.35);
            let bead = Rect::from_center_size(pos2(inner.left() + (x + 0.5) * cell, inner.center().y), vec2(cell * (1.0 + stretch), inner.height() * (1.0 - stretch * 0.28)));
            glass(ui.painter(), bead.intersect(inner), Glass::BEAD);
            for (i, (to, label, glyph)) in TABS.iter().enumerate() {
                let r = Rect::from_min_size(pos2(inner.left() + i as f32 * cell, inner.top()), vec2(cell, inner.height()));
                let (tapped, k) = tap(ui, cx, r, Id::unique(("tab", i)));
                let on = i == selected;
                let (lit, light) = pressed(r.shrink2(vec2(2.0, 1.0)), k, Glass::BEAD);
                if light.press > 0.0 {
                    ui.painter().rect_filled(lit.intersect(inner), 30.0, Color32::from_white_alpha((34.0 * light.press) as u8));
                }
                // The bead marks the tab; tinted text on tinted glass is hard to read.
                let c = if on { TEXT } else { Color32::from_white_alpha(225) };
                icon(ui.painter(), r.center() - vec2(0.0, 8.0), glyph, 24.0 * k, c, on);
                centred(ui.painter(), r.center() + vec2(0.0, 15.0), label, TAB, c, cell);
                cx.mark(label, r);
                if tapped {
                    // Again on its first screen: back to the top. The app handles the rest.
                    if on && at_root {
                        cx.acts.push(Act::Top);
                    } else {
                        cx.send(Msg::SelectTab(*to));
                    }
                }
            }
        });
    }
}

/// Bottom of the row of floating header controls, below the status bar.
pub const HEADER: f32 = 62.0;

const SMALL: Glass = Glass { bezel: 13.0, bend: 24.0, shadow: 0.3, melt: 0.7, ..Glass::CLEAR };

/// Round glass button, 44 points.
pub fn round_button(ctx: &Context, cx: &mut Cx, name: &str, centre: Pos2, glyph: &str) -> bool {
    let rect = Rect::from_center_size(centre, vec2(44.0, 44.0));
    let mut tapped = false;
    float(ctx, name, rect, Order::Foreground, |ui| {
        let (t, k) = tap(ui, cx, rect, Id::unique((name, "button")));
        let (shape, style) = pressed(rect, k, SMALL);
        glass(ui.painter(), shape, style);
        icon(ui.painter(), centre, glyph, 21.0, TEXT, false);
        tapped = t;
        cx.mark(name, rect);
    });
    tapped
}

pub fn back_button(ctx: &Context, cx: &mut Cx) {
    let at = pos2(ctx.content_rect().left() + MARGIN + 20.0, cx.insets.top + 32.0);
    if round_button(ctx, cx, "back", at, ph::CARET_LEFT) {
        cx.send(Msg::Back);
    }
}

/// Page title in a glass capsule, between the round buttons.
pub fn title_capsule(ctx: &Context, cx: &Cx, title: &str, alpha: f32) {
    if alpha <= 0.01 {
        return;
    }
    let s = ctx.content_rect();
    let centre = pos2(s.center().x, cx.insets.top + 32.0);
    let max = s.width() - 2.0 * (MARGIN + 54.0);
    let g = layout(&ctx.layer_painter(LayerId::background()), title, BODY_SEMI, TEXT.gamma_multiply(alpha), max - 36.0, 1);
    let rect = Rect::from_center_size(centre, vec2(g.size().x + 36.0, 44.0));
    float(ctx, "title", rect, Order::Foreground, |ui| {
        glass(ui.painter(), rect, Glass { opacity: alpha, ..SMALL });
        ui.painter().galley(rect.center() - g.size() / 2.0, g, TEXT);
    });
}

pub fn toast(ctx: &Context, cx: &mut Cx, message: &str) {
    let s = ctx.content_rect();
    let g = layout(&ctx.layer_painter(LayerId::background()), message, LABEL, TEXT, (s.width() - 90.0).min(420.0), 4);
    let rect = Align2::CENTER_BOTTOM.anchor_size(pos2(s.center().x, s.bottom() - cx.insets.bottom.max(cx.insets.keyboard) - BAR_SPACE - 8.0), g.size() + vec2(40.0, 26.0));
    float(ctx, "toast", rect, Order::Tooltip, |ui| {
        glass(ui.painter(), rect, Glass { radius: 24.0, ..Glass::SHEET });
        ui.painter().galley(rect.center() - g.size() / 2.0, g, TEXT);
    });
    cx.mark(message, rect);
}

/// Everything behind a menu or dialog: dimmed, and a tap closes. Draw the panel afterwards.
fn backdrop(ctx: &Context, cx: &mut Cx) -> bool {
    let s = ctx.content_rect();
    let mut close = false;
    float(ctx, "overlay-back", s, Order::Foreground, |ui| {
        ui.painter().rect_filled(s, 0.0, Color32::from_black_alpha(90));
        close = ui.interact(s, Id::unique("overlay-dismiss"), Sense::click()).clicked();
    });
    ctx.move_to_top(LayerId::new(Order::Foreground, Id::unique("overlay-back")));
    cx.unmark(); // nothing below can be tapped
    close
}

pub fn menu(ctx: &Context, cx: &mut Cx, s: &State, menu: Menu) {
    let screen = ctx.content_rect();
    let close = backdrop(ctx, cx);
    match menu {
        Menu::Sort => {
            let Some(Route::Library { id: library, .. }) = s.nav.top() else {
                cx.acts.push(Act::Menu(None));
                return;
            };
            let current = s.sorts.get(library).copied().unwrap_or_default();
            const ROW: f32 = 50.0;
            let size = vec2(232.0, ROW * SORTS.len() as f32 + 12.0);
            let rect = Rect::from_min_size(pos2(screen.right() - MARGIN - size.x, cx.insets.top + 64.0), size);
            float(ctx, "sort-menu", rect, Order::Tooltip, |ui| {
                glass(ui.painter(), rect, Glass { radius: 26.0, ..Glass::SHEET });
                for (i, (sort, label)) in SORTS.into_iter().enumerate() {
                    let r = Rect::from_min_size(rect.min + vec2(0.0, 6.0 + i as f32 * ROW), vec2(size.x, ROW));
                    let (tapped, k) = tap(ui, cx, r, Id::unique(("sort", i)));
                    cx.mark(label, r);
                    let on = sort == current;
                    let (bead, style) = pressed(r.shrink2(vec2(6.0, 3.0)), k, Glass::BEAD);
                    if on || style.press > 0.0 {
                        glass(ui.painter(), bead, style);
                    }
                    text(ui.painter(), r.left_center() + vec2(48.0, -10.0), label, BODY_SEMI, if on { LIT } else { TEXT }, 170.0, 1);
                    if on {
                        icon(ui.painter(), r.left_center() + vec2(28.0, 0.0), ph::CHECK, 18.0, LIT, false);
                    }
                    if tapped {
                        cx.send(Msg::SetSort { library: library.clone(), sort });
                    }
                }
            });
        }
    }
    if close && cx.acts.is_empty() {
        cx.acts.push(Act::Menu(None));
    }
}

const SORTS: [(Sort, &str); 4] = [(Sort::Name, "Name"), (Sort::Added, "Recently added"), (Sort::Released, "Release date"), (Sort::Rating, "Rating")];

/// Switches in the dialog on screen. All off when it opens.
#[derive(Default)]
pub struct DialogForm {
    on: [bool; 2],
}

struct Dialog<'a> {
    title: &'a str,
    body: &'a str,
    switches: &'a [&'a str],
    confirm: &'a str,
    tone: Tone,
}

/// A question of the app: at most one is on screen, and "Cancel" or a tap outside closes it.
pub fn overlay(ctx: &Context, cx: &mut Cx, s: &State, o: &Overlay, form: &mut DialogForm) {
    let close = backdrop(ctx, cx);
    let danger = |title, body, switches, confirm| Dialog { title, body, switches, confirm, tone: Tone::Danger };
    match o {
        Overlay::AskVideoConversion { .. } => {
            let body = "This phone can't play the video as it is. The server can convert it while you watch. That is heavy work for a small server and may stutter.";
            if dialog(ctx, cx, form, Dialog { title: "Convert the video?", body, switches: &[], confirm: "Convert and play", tone: Tone::Accent }) {
                cx.send(Msg::AllowVideoConversion);
            }
        }
        Overlay::ConfirmSignOut => {
            let n = s.downloads.jobs.len();
            let also = format!("Also delete {n} download{}", if n == 1 { "" } else { "s" });
            let switches: &[&str] = if n > 0 { &[&also] } else { &[] };
            if dialog(ctx, cx, form, danger("Sign out?", "You'll need your password to sign in again.", switches, "Sign out")) {
                cx.send(Msg::SignOut { delete_downloads: n > 0 && form.on[0] });
            }
        }
        Overlay::ConfirmDeleteDownload { id } => {
            let title = s.downloads.jobs.iter().find(|j| j.id == *id).map_or("this download", |j| j.title.as_str());
            let body = format!("\u{201c}{title}\u{201d} will be removed from this phone. It stays on the server.");
            if dialog(ctx, cx, form, danger("Delete download?", &body, &[], "Delete")) {
                cx.send(Msg::Download(DownloadCmd::Delete(id.clone())));
                cx.send(Msg::CloseOverlay);
            }
        }
        Overlay::ConfirmGrab { index } => {
            let release = s.requests.releases.as_ref().and_then(|(t, l)| Some((t.service(), l.value.as_ref()?.get(*index)?)));
            let Some((service, r)) = release else { return cx.send(Msg::CloseOverlay) };
            let why = warning_reasons(r, service).join(". ");
            let body = format!("{} would not pick this release: {why}.", service.label());
            if dialog(ctx, cx, form, Dialog { title: "Download anyway?", body: &body, switches: &[], confirm: "Download", tone: Tone::Accent }) {
                cx.send(Msg::Arr(service, ArrAction::Grab(Box::new(r.clone()))));
            }
        }
        Overlay::ConfirmRemoveFromQueue { service, id } => {
            let queue = s.requests.server(*service).queue.value.as_ref();
            let title = queue.and_then(|q| q.items.iter().find(|i| i.id == *id)).map_or("This download", |i| i.title.as_str());
            let switches = ["Delete it in the download client", "Never grab this release again"];
            let body = format!("{title} will leave {}'s queue.", service.label());
            if dialog(ctx, cx, form, danger("Remove from queue?", &body, &switches, "Remove")) {
                cx.send(Msg::Arr(*service, ArrAction::RemoveFromQueue { id: *id, remove_from_client: form.on[0], blocklist: form.on[1] }));
            }
        }
        Overlay::ConfirmDeleteMedia { service, id, title } => {
            let body = format!("{title} will be removed from {}.", service.label());
            if dialog(ctx, cx, form, danger("Remove it?", &body, &["Also delete the files on the server"], "Remove")) {
                cx.send(Msg::Arr(*service, ArrAction::Delete { id: *id, delete_files: form.on[0] }));
            }
        }
        Overlay::ConfirmDeleteTorrent { hash } => {
            let name = s.qbit.main.torrents.get(hash).map_or("This torrent", |t| t.name.as_str());
            let body = format!("{name} will be removed from qBittorrent.");
            if dialog(ctx, cx, form, danger("Delete torrent?", &body, &["Also delete its files on the server"], "Delete")) {
                cx.send(Msg::Torrent(TorrentAction::Delete { hash: hash.clone(), files: form.on[0] }));
            }
        }
        // Drawn as pages.
        Overlay::AddMedia { .. } | Overlay::Releases { .. } | Overlay::Torrent { .. } | Overlay::AddTorrent | Overlay::TorrentLimits | Overlay::AppUpdate | Overlay::Seerr { .. } => {}
    }
    if close && cx.acts.is_empty() {
        cx.send(Msg::CloseOverlay);
    }
}

fn dialog(ctx: &Context, cx: &mut Cx, form: &mut DialogForm, d: Dialog) -> bool {
    let s = ctx.content_rect();
    let width = (s.width() - 48.0).min(380.0);
    let g = layout(&ctx.layer_painter(LayerId::background()), d.body, BODY, TEXT_2, width - 48.0, 8);
    let extra = d.switches.len() as f32 * SWITCH_ROW;
    let rect = Rect::from_center_size(s.center(), vec2(width, g.size().y + 158.0 + extra));
    let (mut yes, mut no) = (false, false);
    float(ctx, "dialog", rect, Order::Tooltip, |ui| {
        glass(ui.painter(), rect, Glass::SHEET);
        text(ui.painter(), rect.min + vec2(24.0, 22.0), d.title, HEADING, TEXT, width - 48.0, 1);
        let below = rect.top() + 56.0 + g.size().y + 6.0;
        ui.painter().galley(rect.min + vec2(24.0, 56.0), g, TEXT_2);
        for (i, label) in d.switches.iter().enumerate() {
            let r = Rect::from_min_size(pos2(rect.left() + 24.0, below + i as f32 * SWITCH_ROW), vec2(width - 48.0, SWITCH_ROW));
            if switch(ui, cx, r, label, form.on[i], Id::unique(("dialog-switch", i))) {
                form.on[i] = !form.on[i];
            }
        }
        let y = rect.bottom() - 70.0;
        let small = (width - 60.0) * 0.38;
        no = button(ui, cx, Rect::from_min_size(pos2(rect.left() + 24.0, y), vec2(small, 48.0)), "Cancel", None, Tone::Clear, Id::unique("dialog-no"));
        yes = button(ui, cx, Rect::from_min_size(pos2(rect.left() + 36.0 + small, y), vec2(width - 60.0 - small, 48.0)), d.confirm, None, d.tone, Id::unique("dialog-yes"));
    });
    if no {
        cx.send(Msg::CloseOverlay);
    }
    yes
}
