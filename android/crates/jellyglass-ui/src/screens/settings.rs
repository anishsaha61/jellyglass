use super::{
    requests::{trouble, BOTH},
    title,
};
use crate::{theme::*, widgets::*, Cx, Keyboard};
use egui::{pos2, vec2, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{arr::Service, Msg, Overlay, Secret, Settings, State};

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
            if button(ui, cx, r, "Change", None, Look::Secondary, cx.page.with((name, "change"))) {
                (self.editing, self.url) = (true, info.url.clone());
            }
            cx.mark(&format!("change {name}"), r);
            let r = r.translate(vec2(half + 10.0, 0.0));
            if button(ui, cx, r, "Remove", None, Look::Danger, cx.page.with((name, "forget"))) {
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
            spinner(ui, r.center(), cx.time);
        } else {
            let label = format!("Test and save {name}");
            let pressed = button(ui, cx, r, &label, None, if filled { Look::Primary } else { Look::Secondary }, cx.page.with((name, "save")));
            if (pressed || entered) && filled {
                ui.memory_mut(|m| m.stop_text_input());
                self.sent = true;
                cx.send(Msg::SaveArr { service, url: self.url.trim().to_owned(), api_key: Secret(self.key.trim().to_owned()) });
            }
        }
        if self.editing && button(ui, cx, Rect::from_min_size(pos2(r.right() + 10.0, y), vec2(100.0, 48.0)), "Cancel", None, Look::Secondary, cx.page.with((name, "cancel"))) {
            *self = Self::default();
        }
        r.bottom() + 28.0
    }
}

pub(crate) fn draw(ui: &mut Ui, cx: &mut Cx, s: &State, arr: &mut ArrForms, top: f32) -> f32 {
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

    for (service, form) in BOTH.into_iter().zip(&mut arr.0) {
        y = form.draw(ui, cx, s, service, y);
    }

    let r = card(ui, y, 1, ROW).shrink2(vec2(16.0, 0.0));
    if switch(ui, cx, r, "Less glass", s.settings.reduce_glass, cx.page.with("glass")) {
        cx.send(Msg::SetSettings(Settings { reduce_glass: !s.settings.reduce_glass, ..s.settings.clone() }));
    }
    y = r.bottom() + 24.0;

    if button(ui, cx, Rect::from_min_size(pos2(left, y), vec2(w, 50.0)), "Sign out", None, Look::Danger, cx.page.with("sign-out")) {
        cx.send(Msg::Show(Overlay::ConfirmSignOut));
    }
    y + 70.0
}
