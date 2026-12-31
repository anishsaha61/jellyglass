use super::{
    app_update,
    requests::{trouble, trouble_with, BOTH},
    title,
};
use crate::{theme::*, widgets::*, Cx, Keyboard};
use egui::{pos2, vec2, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{arr::Service, ErrorKind, Msg, Overlay, Secret, Settings, State};

const ROW: f32 = 52.0;

/// Address and key being typed, for Radarr and Sonarr.
#[derive(Default)]
pub struct ArrForms([ArrForm; 2]);

#[derive(Default)]
struct ArrForm {
    url: String,
    key: String,
    /// Changing a server that is already set up.
    editing: bool,
    /// Waiting for the answer to "Test and save".
    sent: bool,
}

impl ArrForm {
    fn draw(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, service: Service, mut y: f32) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let (server, name) = (s.requests.server(service), service.label());
        if self.sent && !server.test.refreshing {
            self.sent = false;
            if server.test.error.is_none() {
                *self = Self::default();
            }
        }
        text(ui.painter(), pos2(left, y), name, HEADING, TEXT, w, 1);
        y += 34.0;
        if let Some(info) = server.config.as_ref().filter(|_| !self.editing) {
            let ok = !server.unreachable;
            icon(ui.painter(), pos2(left + 9.0, y + 10.0), if ok { ph::CHECK_CIRCLE } else { ph::WARNING }, 18.0, if ok { ACCENT } else { GOLD }, ok);
            y = text(ui.painter(), pos2(left + 26.0, y), &info.url, BODY, TEXT, w - 26.0, 1).bottom() + 2.0;
            let version = server.test.value.as_ref().map(|t| format!("Version {}", t.status.version));
            let state = match (ok, version) {
                (false, _) => "Can't be reached right now".to_owned(),
                (true, Some(v)) => v,
                (true, None) => "Set up".to_owned(),
            };
            let state = if info.encrypted { state } else { format!("{state} \u{00b7} not encrypted") };
            y = text(ui.painter(), pos2(left + 26.0, y), &state, CAPTION, TEXT_2, w - 26.0, 1).bottom() + 12.0;
            let half = (w - 10.0) / 2.0;
            let r = Rect::from_min_size(pos2(left, y), vec2(half, 44.0));
            if button(ui, cx, r, "Change", None, Tone::Clear, cx.page.with((name, "change"))) {
                (self.editing, self.url) = (true, info.url.clone());
            }
            cx.mark(&format!("change {name}"), r);
            let r = r.translate(vec2(half + 10.0, 0.0));
            if button(ui, cx, r, "Remove", None, Tone::Danger, cx.page.with((name, "forget"))) {
                cx.send(Msg::ForgetArr(service));
            }
            cx.mark(&format!("forget {name}"), r);
            return r.bottom() + 28.0;
        }
        let r = Rect::from_min_size(pos2(left, y), vec2(w, 52.0));
        let port = service.default_port();
        field(ui, cx, r, if service == Service::Radarr { "radarr-url" } else { "sonarr-url" }, &mut self.url, &format!("{name} address, e.g. 192.168.0.111:{port}"), Keyboard::Address, true);
        let r = r.translate(vec2(0.0, 62.0));
        let hint = if server.config.is_some() { format!("{name} API key (unchanged)") } else { format!("{name} API key") };
        let entered = field(ui, cx, r, if service == Service::Radarr { "radarr-key" } else { "sonarr-key" }, &mut self.key, &hint, Keyboard::Plain, true);
        y = r.bottom() + 8.0;
        y = text(ui.painter(), pos2(left + 2.0, y), &format!("In {name}: Settings, General, API Key."), CAPTION, TEXT_3, w, 1).bottom() + 10.0;
        y = trouble(ui, y, service, &server.test);
        let filled = !self.url.trim().is_empty() && (server.config.is_some() || !self.key.trim().is_empty());
        let r = Rect::from_min_size(pos2(left, y), vec2(if self.editing { w - 110.0 } else { w }, 48.0));
        if server.test.refreshing {
            waiting(ui, r, cx.time);
        } else {
            let label = format!("Test and save {name}");
            let pressed = button(ui, cx, r, &label, None, if filled { Tone::Accent } else { Tone::Clear }, cx.page.with((name, "save")));
            if (pressed || entered) && filled {
                ui.memory_mut(|m| m.stop_text_input());
                self.sent = true;
                cx.send(Msg::SaveArr { service, url: self.url.trim().to_owned(), api_key: Secret(self.key.trim().to_owned()) });
            }
        }
        if self.editing && button(ui, cx, Rect::from_min_size(pos2(r.right() + 10.0, y), vec2(100.0, 48.0)), "Cancel", None, Tone::Clear, cx.page.with((name, "cancel"))) {
            *self = Self::default();
        }
        r.bottom() + 28.0
    }
}

/// Address and sign-in being typed, for qBittorrent.
#[derive(Default)]
pub struct QbitForm {
    url: String,
    user: String,
    password: String,
    editing: bool,
    sent: bool,
}

impl QbitForm {
    fn draw(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, mut y: f32) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let q = &s.qbit;
        if self.sent && !q.test.refreshing {
            self.sent = false;
            match &q.test.error {
                None => *self = Self::default(),
                // It can't be read or emptied at once, so start over. Not for a server that is away.
                Some(e) if e.kind == ErrorKind::ServerRefused => self.password.clear(),
                Some(_) => {}
            }
        }
        text(ui.painter(), pos2(left, y), "qBittorrent", HEADING, TEXT, w, 1);
        y += 34.0;
        let id = cx.page.with("qbit");
        if let Some(info) = q.config.as_ref().filter(|_| !self.editing) {
            let ok = q.sync.error.is_none();
            icon(ui.painter(), pos2(left + 9.0, y + 10.0), if ok { ph::CHECK_CIRCLE } else { ph::WARNING }, 18.0, if ok { ACCENT } else { GOLD }, ok);
            y = text(ui.painter(), pos2(left + 26.0, y), &info.url, BODY, TEXT, w - 26.0, 1).bottom() + 2.0;
            let mut state: Vec<String> = Vec::new();
            match (&q.sync.error, &q.test.value) {
                (Some(e), _) => state.push(e.message.clone()),
                (None, Some(server)) => state.push(format!("Version {}", server.version.trim_start_matches('v'))),
                (None, None) => {}
            }
            match q.test.value.as_ref().is_some_and(|server| server.open) {
                true => state.push("no password needed".into()),
                false if info.username.is_empty() => {}
                false => state.push(format!("signed in as {}", info.username)),
            }
            if !info.encrypted {
                state.push("not encrypted".into());
            }
            y = text(ui.painter(), pos2(left + 26.0, y), &state.join(" \u{00b7} "), CAPTION, TEXT_2, w - 26.0, 2).bottom() + 12.0;
            let half = (w - 10.0) / 2.0;
            let r = Rect::from_min_size(pos2(left, y), vec2(half, 44.0));
            if quiet_button(ui, cx, r, "Change", None, Tone::Clear, id.with("change")) {
                (self.editing, self.url, self.user) = (true, info.url.clone(), info.username.clone());
            }
            cx.mark("change qBittorrent", r);
            let r = r.translate(vec2(half + 10.0, 0.0));
            if quiet_button(ui, cx, r, "Sign out", None, Tone::Danger, id.with("forget")) {
                cx.send(Msg::ForgetQbit);
            }
            cx.mark("sign out of qBittorrent", r);
            return r.bottom() + 28.0;
        }
        let r = Rect::from_min_size(pos2(left, y), vec2(w, 52.0));
        field(ui, cx, r, "qbit-url", &mut self.url, "qBittorrent address, e.g. 192.168.0.111:8080", Keyboard::Address, true);
        let r = r.translate(vec2(0.0, 62.0));
        field(ui, cx, r, "qbit-user", &mut self.user, "qBittorrent user name", Keyboard::Plain, true);
        let r = r.translate(vec2(0.0, 62.0));
        let hint = if q.config.is_some() { "qBittorrent password (unchanged)" } else { "qBittorrent password" };
        let entered = field(ui, cx, r, "qbit-password", &mut self.password, hint, Keyboard::Password, true);
        y = r.bottom() + 8.0;
        let url = self.url.trim().to_ascii_lowercase();
        let readable = !url.is_empty() && !url.starts_with("https:");
        let hint = match readable {
            true => "Without https:// the password travels unencrypted: others in the same network could read it.",
            false => "The sign-in of its Web UI. Leave both empty if qBittorrent doesn't ask this phone.",
        };
        y = text(ui.painter(), pos2(left + 2.0, y), hint, CAPTION, if readable { GOLD } else { TEXT_3 }, w - 4.0, 3).bottom() + 10.0;
        y = trouble_with(ui, y, "qBittorrent", &q.test);
        let r = Rect::from_min_size(pos2(left, y), vec2(if self.editing { w - 110.0 } else { w }, 48.0));
        if q.test.refreshing {
            waiting(ui, r, cx.time);
        } else {
            let filled = !url.is_empty();
            let pressed = button(ui, cx, r, "Test and save qBittorrent", None, if filled { Tone::Accent } else { Tone::Clear }, id.with("save"));
            if (pressed || entered) && filled {
                ui.memory_mut(|m| m.stop_text_input());
                self.sent = true;
                cx.send(Msg::SaveQbit { url: self.url.trim().to_owned(), username: self.user.trim().to_owned(), password: Secret(self.password.clone()) });
            }
        }
        if self.editing && button(ui, cx, Rect::from_min_size(pos2(r.right() + 10.0, y), vec2(100.0, 48.0)), "Cancel", None, Tone::Clear, id.with("cancel")) {
            *self = Self::default();
        }
        r.bottom() + 28.0
    }
}

/// Address and key being typed, for Seerr.
#[derive(Default)]
pub struct SeerrForm {
    url: String,
    key: String,
    editing: bool,
    sent: bool,
}

impl SeerrForm {
    fn draw(&mut self, ui: &mut Ui, cx: &mut Cx, s: &State, mut y: f32) -> f32 {
        let screen = ui.max_rect();
        let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
        let seerr = &s.seerr;
        if self.sent && !seerr.test.refreshing {
            self.sent = false;
            if seerr.test.error.is_none() {
                *self = Self::default();
            }
        }
        text(ui.painter(), pos2(left, y), "Seerr", HEADING, TEXT, w, 1);
        y += 34.0;
        let id = cx.page.with("seerr");
        if let Some(info) = seerr.config.as_ref().filter(|_| !self.editing) {
            let failed = seerr.rows.iter().find_map(|r| r.error.as_ref());
            let ok = failed.is_none();
            icon(ui.painter(), pos2(left + 9.0, y + 10.0), if ok { ph::CHECK_CIRCLE } else { ph::WARNING }, 18.0, if ok { ACCENT } else { GOLD }, ok);
            y = text(ui.painter(), pos2(left + 26.0, y), &info.url, BODY, TEXT, w - 26.0, 1).bottom() + 2.0;
            let mut state = match (failed, &seerr.test.value) {
                (Some(e), _) => e.message.clone(),
                (None, Some(c)) => format!("Version {} \u{00b7} requests as {}", c.version, c.user),
                (None, None) => "Set up".to_owned(),
            };
            if !info.encrypted {
                state.push_str(" \u{00b7} not encrypted");
            }
            y = text(ui.painter(), pos2(left + 26.0, y), &state, CAPTION, TEXT_2, w - 26.0, 2).bottom() + 12.0;
            let half = (w - 10.0) / 2.0;
            let r = Rect::from_min_size(pos2(left, y), vec2(half, 44.0));
            if button(ui, cx, r, "Change", None, Tone::Clear, id.with("change")) {
                (self.editing, self.url) = (true, info.url.clone());
            }
            cx.mark("change Seerr", r);
            let r = r.translate(vec2(half + 10.0, 0.0));
            if button(ui, cx, r, "Remove", None, Tone::Danger, id.with("forget")) {
                cx.send(Msg::ForgetSeerr);
            }
            cx.mark("forget Seerr", r);
            return r.bottom() + 28.0;
        }
        let r = Rect::from_min_size(pos2(left, y), vec2(w, 52.0));
        field(ui, cx, r, "seerr-url", &mut self.url, "Seerr address, e.g. 192.168.0.111:5055", Keyboard::Address, true);
        let r = r.translate(vec2(0.0, 62.0));
        let hint = if seerr.config.is_some() { "Seerr API key (unchanged)" } else { "Seerr API key" };
        let entered = field(ui, cx, r, "seerr-key", &mut self.key, hint, Keyboard::Plain, true);
        y = r.bottom() + 8.0;
        let help = "In Seerr: Settings, General, API Key. It acts as the administrator, so requests are approved at once.";
        y = text(ui.painter(), pos2(left + 2.0, y), help, CAPTION, TEXT_3, w - 4.0, 3).bottom() + 10.0;
        y = trouble_with(ui, y, "Seerr", &seerr.test);
        let filled = !self.url.trim().is_empty() && (seerr.config.is_some() || !self.key.trim().is_empty());
        let r = Rect::from_min_size(pos2(left, y), vec2(if self.editing { w - 110.0 } else { w }, 48.0));
        if seerr.test.refreshing {
            waiting(ui, r, cx.time);
        } else {
            let pressed = button(ui, cx, r, "Test and save Seerr", None, if filled { Tone::Accent } else { Tone::Clear }, id.with("save"));
            if (pressed || entered) && filled {
                ui.memory_mut(|m| m.stop_text_input());
                self.sent = true;
                cx.send(Msg::SaveSeerr { url: self.url.trim().to_owned(), api_key: Secret(self.key.trim().to_owned()) });
            }
        }
        if self.editing && button(ui, cx, Rect::from_min_size(pos2(r.right() + 10.0, y), vec2(100.0, 48.0)), "Cancel", None, Tone::Clear, id.with("cancel")) {
            *self = Self::default();
        }
        r.bottom() + 28.0
    }
}

pub(crate) fn draw(ui: &mut Ui, cx: &mut Cx, s: &State, arr: &mut ArrForms, qbit: &mut QbitForm, seerr: &mut SeerrForm, top: f32) -> f32 {
    let screen = ui.max_rect();
    let (left, w) = (screen.left() + MARGIN, screen.width() - 2.0 * MARGIN);
    let mut y = title(ui, cx, top, "Settings");
    let Some(account) = &s.account else { return y };
    let encrypted = account.server_url.starts_with("https://");
    let rows = [
        ("Signed in as", account.user_name.as_str()),
        ("Server", account.server_name.as_str()),
        ("Address", account.server_url.as_str()),
        ("Connection", if encrypted { "Encrypted" } else { "Not encrypted" }),
        ("App version", &cx.version),
    ];
    let r = card(ui, y, rows.len(), ROW);
    for (i, (name, value)) in rows.iter().enumerate() {
        let ry = y + i as f32 * ROW;
        text(ui.painter(), pos2(left + 16.0, ry + 15.0), name, BODY, TEXT_2, 130.0, 1);
        let g = layout(ui.painter(), value, BODY, TEXT, w - 150.0, 1);
        ui.painter().galley(pos2(left + w - 16.0 - g.size().x, ry + 15.0), g, TEXT);
    }
    y = r.bottom() + 24.0;
    y = app_update::section(ui, cx, s, y);

    for (service, form) in BOTH.into_iter().zip(&mut arr.0) {
        y = form.draw(ui, cx, s, service, y);
    }
    y = qbit.draw(ui, cx, s, y);
    y = seerr.draw(ui, cx, s, y);

    let all = card(ui, y, 4, ROW).shrink2(vec2(16.0, 0.0));
    let r = Rect::from_min_size(all.min, vec2(all.width(), ROW));
    if switch(ui, cx, r, "Quality labels on posters", s.settings.quality_labels, cx.page.with("quality")) {
        cx.send(Msg::SetSettings(Settings { quality_labels: !s.settings.quality_labels, ..s.settings.clone() }));
    }
    let r = r.translate(vec2(0.0, ROW));
    if switch(ui, cx, r, "OLED black", s.settings.oled_black, cx.page.with("oled")) {
        cx.send(Msg::SetSettings(Settings { oled_black: !s.settings.oled_black, ..s.settings.clone() }));
    }
    let r = r.translate(vec2(0.0, ROW));
    if switch(ui, cx, r, "Less glass", s.settings.reduce_glass, cx.page.with("glass")) {
        cx.send(Msg::SetSettings(Settings { reduce_glass: !s.settings.reduce_glass, ..s.settings.clone() }));
    }
    let r = r.translate(vec2(0.0, ROW));
    if switch(ui, cx, r, "Show scrolling speed", s.settings.show_stats, cx.page.with("stats")) {
        cx.send(Msg::SetSettings(Settings { show_stats: !s.settings.show_stats, ..s.settings.clone() }));
    }
    y = r.bottom() + 24.0;

    if button(ui, cx, Rect::from_min_size(pos2(left, y), vec2(w, 50.0)), "Sign out", None, Tone::Danger, cx.page.with("sign-out")) {
        cx.send(Msg::Show(Overlay::ConfirmSignOut));
    }
    y + 70.0
}
