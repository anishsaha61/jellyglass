use crate::{gpu::{glass, Glass}, theme::*, widgets::*, Cx, Keyboard};
use egui::{pos2, vec2, Id, Rect, Ui};
use egui_phosphor::regular as ph;
use jellyglass_app::{downloads::Status, Msg, Secret, State, Tab};

#[derive(Default)]
pub struct Login {
    address: String,
    user: String,
    password: String,
    prefilled: bool,
}

impl Login {
    /// After an expired session: everything but the password.
    pub(crate) fn prefill(&mut self, s: &State) {
        if let (false, Some(old)) = (self.prefilled, &s.login.expired) {
            self.address = old.server_url.clone();
            self.user = old.user_name.clone();
        }
        self.prefilled = s.login.expired.is_some();
    }

    pub(crate) fn draw(&mut self, ui: &mut Ui, cx: &mut Cx, state: &State) {
        let s = ui.max_rect();
        let w = (s.width() - 48.0).min(420.0);
        let x = s.center().x - w / 2.0;
        // Shift up while the keyboard is open, so that the button stays visible.
        let raise = ui.ctx().animate_bool_with_time(Id::unique("raise"), cx.insets.keyboard > 0.0, 0.18);
        let mut y = egui::lerp(s.height() * 0.27..=cx.insets.top + 20.0, raise);

        // Brand mark: three panes of glass.
        let c = pos2(x + 27.0, y + 27.0);
        let p = &over(ui);
        for (i, a) in [0.16, 0.32, 0.90].into_iter().enumerate() {
            let r = Rect::from_center_size(c + vec2(i as f32 * 7.0 - 7.0, 0.0), vec2(30.0, 44.0));
            glass(p, r, Glass { radius: 10.0, bezel: 7.0, tint: ACCENT.gamma_multiply(a), ..Glass::CONTROL });
        }
        icon(p, c + vec2(8.0, 0.0), ph::PLAY, 17.0, ON_ACCENT, true);
        y += 72.0;

        let (label, filled, entered);
        match &state.login.server {
            None => {
                text(ui.painter(), pos2(x, y), "Connect to Jellyfin", TITLE, TEXT, w, 1);
                y += 40.0;
                let why = if state.login.expired.is_some() { "Your sign-in has ended. Sign in again to go on." } else { "The address you use on your home network or VPN." };
                y = text(ui.painter(), pos2(x, y), why, BODY, TEXT_2, w, 2).bottom() + 16.0;
                let r = Rect::from_min_size(pos2(x, y), vec2(w, 54.0));
                entered = field(ui, cx, r, "address", &mut self.address, "https://192.168.0.111:18096", Keyboard::Address, true);
                y += 70.0;
                (label, filled) = ("Connect", !self.address.trim().is_empty());
            }
            Some(server) => {
                text(ui.painter(), pos2(x, y), &format!("Sign in to {}", server.name), TITLE, TEXT, w, 1);
                y += 38.0;
                let g = text(ui.painter(), pos2(x, y), &server.url, LABEL, TEXT_2, w - 90.0, 1);
                let at = pos2(g.right() + 10.0 + link_width(ui, "Change") / 2.0, y + 9.0);
                if link(ui, cx, at, "Change", Tone::Clear, Id::unique("change")) {
                    cx.send(Msg::ChangeServer);
                }
                y += 36.0;
                if !server.is_encrypted() {
                    icon(ui.painter(), pos2(x + 8.0, y + 9.0), ph::WARNING, 16.0, GOLD, false);
                    y = text(ui.painter(), pos2(x + 24.0, y), "Not encrypted. Others on this network could read your password.", CAPTION, GOLD, w - 24.0, 2).bottom() + 10.0;
                }
                let r = Rect::from_min_size(pos2(x, y), vec2(w, 54.0));
                if field(ui, cx, r, "user", &mut self.user, "User name", Keyboard::Plain, false) {
                    ui.memory_mut(|m| m.request_focus(Id::unique("password")));
                }
                entered = field(ui, cx, r.translate(vec2(0.0, 64.0)), "password", &mut self.password, "Password", Keyboard::Password, false);
                y += 134.0;
                (label, filled) = ("Sign in", !self.user.trim().is_empty());
            }
        }
        let r = Rect::from_min_size(pos2(x, y), vec2(w, 52.0));
        if state.login.busy {
            waiting(ui, r, cx.time);
        } else {
            let pressed = button(ui, cx, r, label, None, if filled { Tone::Accent } else { Tone::Clear }, Id::unique("login-go"));
            if (pressed || entered) && filled {
                ui.memory_mut(|m| m.stop_text_input());
                cx.send(match state.login.server {
                    None => Msg::Connect { address: self.address.clone() },
                    Some(_) => Msg::Login { user: self.user.trim().to_owned(), password: Secret(self.password.clone()) },
                });
            }
        }
        y = r.bottom() + 16.0;
        if let Some(e) = &state.login.error {
            y = text(ui.painter(), pos2(x, y), &e.message, LABEL, DANGER, w, 6).bottom() + 16.0;
        }
        if state.downloads.jobs.iter().any(|j| j.status == Status::Completed) && cx.insets.keyboard <= 0.0 {
            let r = Rect::from_min_size(pos2(x, y), vec2(w, 48.0));
            if button(ui, cx, r, "Watch downloads", Some((ph::DOWNLOAD_SIMPLE, false)), Tone::Clear, Id::unique("login-downloads")) {
                cx.send(Msg::SelectTab(Tab::Downloads));
            }
        }
    }
}
