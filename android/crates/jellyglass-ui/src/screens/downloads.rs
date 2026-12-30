use super::title;
use crate::{chrome, theme::*, widgets::*, words, Cx};
use egui::{pos2, vec2, Color32, Context, Id, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{
    arr::format::bytes,
    core::models::Item,
    downloads::{ErrorKind, Snapshot, Status},
    DownloadCmd, Msg, Overlay, PlayFrom, Route, Settings, State, Tab,
};

const ROW: f32 = 82.0;
/// Progress and its description, below an unfinished download.
const PROGRESS: f32 = 30.0;

/// What the button next to a download does now.
struct Step {
    name: &'static str,
    glyph: &'static str,
    cmd: DownloadCmd,
}

fn next_step(j: &Snapshot) -> Option<Step> {
    let id = j.id.clone();
    let restart = j.error.as_ref().is_some_and(|e| matches!(e.kind, ErrorKind::RemoteChanged | ErrorKind::SizeMismatch));
    Some(match j.status {
        Status::Queued | Status::Running => Step { name: "Pause", glyph: ph::PAUSE, cmd: DownloadCmd::Pause(id) },
        Status::Paused => Step { name: "Continue", glyph: ph::DOWNLOAD_SIMPLE, cmd: DownloadCmd::Resume(id) },
        // Going on would mix two different files.
        Status::Failed if restart => Step { name: "Start again", glyph: ph::ARROW_COUNTER_CLOCKWISE, cmd: DownloadCmd::Restart(id) },
        Status::Failed => Step { name: "Try again", glyph: ph::ARROW_CLOCKWISE, cmd: DownloadCmd::Resume(id) },
        Status::Completed => return None,
    })
}

fn progress(j: &Snapshot) -> f32 {
    j.total.filter(|t| *t > 0).map_or(0.0, |t| j.downloaded as f32 / t as f32)
}

/// Download state of a film or episode as one round button of radius `r`: start, pause, continue, delete.
pub(crate) fn button_for(ui: &Ui, cx: &mut Cx, s: &State, item: &Item, r: Rect, id: Id) {
    let c = r.center();
    let radius = r.width() / 2.0;
    let job = s.downloads.job_for(&item.id);
    let done = job.is_some_and(|j| j.status == Status::Completed);
    let (tapped, k) = tap(ui, cx, r.expand((44.0 - r.width()).max(0.0) / 2.0), id);
    ui.painter().circle_filled(c, radius * k, if done { ACCENT.gamma_multiply(0.28) } else { Color32::from_white_alpha(34) });
    let mut mark = |what: &str| cx.mark(&format!("{what} {}", item.name), r);
    match job {
        None if s.downloads.adding.contains(&item.id) => spinner(ui, c, cx.time),
        None => {
            mark("download");
            icon(ui.painter(), c, ph::DOWNLOAD_SIMPLE, radius * 0.86, TEXT, false);
            if tapped {
                cx.send(Msg::AddDownload { item_id: item.id.clone() });
            }
        }
        Some(j) if done => {
            mark("downloaded");
            icon(ui.painter(), c, ph::CHECK_CIRCLE, radius * 0.95, ACCENT, true);
            if tapped {
                cx.send(Msg::Show(Overlay::ConfirmDeleteDownload { id: j.id.clone() }));
            }
        }
        Some(j) => {
            let Some(step) = next_step(j) else { return };
            mark(step.name);
            ring(ui, c, radius - 2.0, progress(j));
            let ink = if j.status == Status::Failed { DANGER } else { TEXT };
            icon(ui.painter(), c, step.glyph, radius * 0.7, ink, false);
            if tapped {
                cx.send(Msg::Download(step.cmd));
            }
        }
    }
}

pub(crate) fn draw(ui: &Ui, cx: &mut Cx, s: &State, top: f32) -> f32 {
    let screen = ui.max_rect();
    let mut y = title(ui, cx, top, "Downloads");
    let d = &s.downloads;
    let mut jobs: Vec<&Snapshot> = d.jobs.iter().collect();
    // Unfinished ones in the order they were added, then the library by name.
    let done = |j: &Snapshot| j.status == Status::Completed;
    jobs.sort_by(|a, b| (done(a), if done(a) { a.title.as_str() } else { "" }, a.added_at_ms).cmp(&(done(b), if done(b) { b.title.as_str() } else { "" }, b.added_at_ms)));
    let (ready, active): (Vec<_>, Vec<_>) = jobs.into_iter().partition(|j| done(j));
    cx.wallpaper = active.iter().chain(&ready).find_map(|j| d.items.get(&j.id)?.item.poster()).map(Into::into);

    if let Some(why) = d.stopped.filter(|_| !active.is_empty()) {
        y = text(ui.painter(), pos2(screen.left() + MARGIN, y), words::stopped(why), BODY, GOLD, screen.width() - 2.0 * MARGIN, 4).bottom() + 12.0;
        if button(ui, cx, Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(140.0, 44.0)), "Continue all", None, Look::Primary, cx.page.with("continue")) {
            cx.send(Msg::Download(DownloadCmd::ResumeAll));
        }
        y += 62.0;
    }
    if active.is_empty() && ready.is_empty() && d.issues.is_empty() {
        icon(ui.painter(), pos2(screen.center().x, y + 100.0), ph::DOWNLOAD_SIMPLE, 44.0, TEXT_3, false);
        centred(ui.painter(), pos2(screen.center().x, y + 146.0), "Nothing on this phone yet", HEADING, TEXT, screen.width() - 40.0);
        let hint = "Tap the arrow on a film, an episode or a season.";
        centred(ui.painter(), pos2(screen.center().x, y + 172.0), hint, BODY, TEXT_2, screen.width() - 40.0);
        y += 210.0;
    }
    if !active.is_empty() {
        y = heading(ui, cx, y, "In progress", active.len() > 1 && active.iter().any(|j| matches!(j.status, Status::Running | Status::Queued)));
        for j in active {
            y = job_row(ui, cx, s, j, y);
        }
        y += 14.0;
    }
    if !ready.is_empty() {
        let size: u64 = ready.iter().map(|j| j.total.unwrap_or(j.downloaded)).sum();
        y = heading(ui, cx, y, &format!("On this phone \u{00b7} {}", bytes(size)), false);
        for j in ready {
            y = job_row(ui, cx, s, j, y);
        }
        y += 14.0;
    }
    for issue in &d.issues {
        y = note(ui, y, "A download is damaged and can't be used any more.");
        if button(ui, cx, Rect::from_min_size(pos2(screen.left() + MARGIN, y - 8.0), vec2(120.0, 44.0)), "Delete it", None, Look::Danger, Id::unique(("issue", &issue.id))) {
            cx.send(Msg::Download(DownloadCmd::Delete(issue.id.clone())));
        }
        y += 52.0;
    }
    limits(ui, cx, s, y)
}

fn heading(ui: &Ui, cx: &mut Cx, y: f32, name: &str, pause_all: bool) -> f32 {
    let s = ui.max_rect();
    text(ui.painter(), pos2(s.left() + MARGIN, y), name, HEADING, TEXT, s.width() - 130.0, 1);
    if pause_all {
        let r = Rect::from_min_size(pos2(s.right() - MARGIN - 80.0, y - 10.0), vec2(80.0, 44.0));
        if tap(ui, cx, r, cx.page.with("pause-all")).0 {
            cx.send(Msg::Download(DownloadCmd::PauseAll));
        }
        cx.mark("Pause all", r);
        centred(ui.painter(), r.center(), "Pause all", LABEL, ACCENT, 80.0);
    }
    y + 38.0
}

fn job_row(ui: &Ui, cx: &mut Cx, s: &State, j: &Snapshot, y: f32) -> f32 {
    let screen = ui.max_rect();
    let done = j.status == Status::Completed;
    let height = if done { ROW } else { ROW + PROGRESS };
    let r = Rect::from_min_size(pos2(screen.left() + MARGIN, y), vec2(screen.width() - 2.0 * MARGIN, height - 14.0));
    if !ui.is_rect_visible(r) {
        return y + height;
    }
    let id = Id::unique(("job", &j.id));
    let item = s.downloads.items.get(&j.id).map(|o| &o.item);
    let (tapped, _) = tap(ui, cx, r, id);
    let art = Rect::from_min_size(r.min, vec2(116.0, 66.0));
    let (play, k) = if done { tap(ui, cx, art, id.with("play")) } else { (false, 1.0) };
    picture(ui, cx, scaled(art, k), item.and_then(|i| i.wide()), 11.0);

    let step = next_step(j);
    let trash = pos2(r.right() - 20.0, art.center().y);
    if icon_button(ui, cx, trash, &format!("Delete {}", j.title), ph::TRASH, TEXT_2, id.with("delete")) {
        cx.send(Msg::Show(Overlay::ConfirmDeleteDownload { id: j.id.clone() }));
    }
    let mut right = r.right() - 48.0;
    if let Some(step) = step {
        let c = trash - vec2(44.0, 0.0);
        if icon_button(ui, cx, c, &format!("{} {}", step.name, j.title), step.glyph, TEXT, id.with("step")) {
            cx.send(Msg::Download(step.cmd));
        }
        right -= 44.0;
    }

    let (x, w) = (art.right() + 12.0, right - art.right() - 12.0);
    let (name, sub) = match item {
        Some(i) => match (&i.series_name, i.episode_code()) {
            (Some(series), Some(code)) => (series.as_str(), format!("{code} \u{00b7} {}", i.name)),
            _ => (i.name.as_str(), String::new()),
        },
        None => (j.title.as_str(), String::new()),
    };
    let mut ty = text(ui.painter(), pos2(x, y + 1.0), name, LABEL, TEXT, w, if sub.is_empty() { 2 } else { 1 }).bottom();
    if !sub.is_empty() {
        ty = text(ui.painter(), pos2(x, ty), &sub, CAPTION, TEXT_2, w, 1).bottom();
    }
    let (status, bad) = words::job(s, j);
    let ink = if bad { DANGER } else { TEXT_2 };
    if done {
        text(ui.painter(), pos2(x, ty + 1.0), &status, CAPTION, ink, w, 2);
        cx.mark(&format!("play {}", j.title), art);
        ui.painter().circle_filled(art.center(), 15.0, Color32::from_black_alpha(120));
        icon(ui.painter(), art.center() + vec2(1.0, 0.0), ph::PLAY, 13.0, TEXT, true);
        if let Some(p) = item.and_then(|i| i.progress()) {
            progress_bar(ui, Rect::from_min_max(art.left_bottom() + vec2(8.0, -9.0), art.right_bottom() + vec2(-8.0, -6.0)), p);
        }
    } else {
        progress_bar(ui, Rect::from_min_size(pos2(r.left(), art.bottom() + 6.0), vec2(r.width(), 4.0)), progress(j));
        text(ui.painter(), pos2(r.left() + 1.0, art.bottom() + 12.0), &status, CAPTION, ink, r.width() - 2.0, 1);
    }
    if let Some(i) = item {
        if play {
            cx.play(&i.id, PlayFrom::Resume);
        } else if tapped {
            cx.send(Msg::Open(Route::Item { id: i.id.clone() }));
        }
    }
    y + height
}

fn limits(ui: &Ui, cx: &mut Cx, s: &State, mut y: f32) -> f32 {
    let screen = ui.max_rect();
    let left = pos2(screen.left() + MARGIN, 0.0);
    let set = &s.settings;
    text(ui.painter(), pos2(left.x, y), "Speed", HEADING, TEXT, 200.0, 1);
    y += 34.0;
    let mut ask = |y: f32, what: &str, options: &[usize], now: usize, id: &str| {
        text(ui.painter(), pos2(left.x, y), what, BODY, TEXT_2, screen.width() - 2.0 * MARGIN, 1);
        let labels: Vec<String> = options.iter().map(|n| n.to_string()).collect();
        let r = choices(ui, cx, y + 28.0, &labels, options.iter().position(|n| *n == now), cx.page.with(id));
        (r.0 + 14.0, r.1.map(|i| options[i]))
    };
    let (next, connections) = ask(y, "Connections per download", &[1, 2, 4, 6, 8], set.download_connections, "connections");
    let (next, parallel) = ask(next, "Downloads at the same time", &[1, 2, 3], set.parallel_downloads, "parallel");
    if connections.is_some() || parallel.is_some() {
        cx.send(Msg::SetSettings(Settings {
            download_connections: connections.unwrap_or(set.download_connections),
            parallel_downloads: parallel.unwrap_or(set.parallel_downloads),
            ..set.clone()
        }));
    }
    let hint = "Changes apply to downloads that start afterwards. Uninstalling Jellyglass deletes all downloads.";
    text(ui.painter(), pos2(left.x, next), hint, CAPTION, TEXT_3, screen.width() - 2.0 * MARGIN, 3).bottom() + 20.0
}

/// Without a session this is the only screen, so it needs the way back.
pub(crate) fn draw_chrome(ctx: &Context, cx: &mut Cx, s: &State) {
    if s.account.is_none() {
        let at = pos2(ctx.content_rect().right() - MARGIN - 22.0, cx.insets.top + 40.0);
        if chrome::round_button(ctx, cx, "Go to sign-in", at, ph::SIGN_IN) {
            cx.send(Msg::SelectTab(Tab::Home));
        }
    }
}
