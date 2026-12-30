use crate::{theme::*, widgets::*, Action, Cx};
use egui::{pos2, vec2, Color32, Id, Key, Modifiers, Rect, Stroke, StrokeKind, TextEdit, Ui};
use egui_phosphor::regular as ph;
use jellyglass_core::models::PublicInfo;

#[derive(Default)]
pub struct Login {
    pub address: String,
    pub user: String,
    pub password: String,
    /// Found at this base address. None: still asking for the address.
    pub server: Option<(String, PublicInfo)>,
    pub busy: bool,
    pub error: Option<String>,
}

impl Login {
    pub fn draw(&mut self, ui: &mut Ui, cx: &mut Cx) {
        let s = ui.max_rect();
        let w = (s.width() - 48.0).min(420.0);
        let x = s.center().x - w / 2.0;
        // Shift up while the keyboard is open, so that the button stays visible.
        let raise = ui.ctx().animate_bool_with_time(Id::unique("raise"), cx.insets.keyboard > 0.0, 0.18);
        let mut y = egui::lerp(s.height() * 0.27..=cx.insets.top + 20.0, raise);

        // Brand mark: three panes of glass.
        let c = pos2(x + 27.0, y + 27.0);
        for (i, a) in [40u8, 80, 230].into_iter().enumerate() {
            let r = Rect::from_center_size(c + vec2(i as f32 * 7.0 - 7.0, 0.0), vec2(30.0, 44.0));
            ui.painter().rect_filled(r, 10.0, ACCENT.gamma_multiply_u8(a));
        }
        icon(ui.painter(), c + vec2(8.0, 0.0), ph::PLAY, 17.0, ON_ACCENT, true);
        y += 72.0;

        let (label, action, filled, entered);
        match self.server.clone() {
            None => {
                text(ui.painter(), pos2(x, y), "Connect to Jellyfin", TITLE, TEXT, w, 1);
                y += 40.0;
                y = text(ui.painter(), pos2(x, y), "The address you use on your home network or VPN.", BODY, TEXT_2, w, 2).bottom() + 16.0;
                let r = Rect::from_min_size(pos2(x, y), vec2(w, 54.0));
                let empty = self.address.is_empty();
                entered = field(ui, r, "address", &mut self.address, "https://192.168.0.111:18096", false, if empty { 78.0 } else { 0.0 });
                if empty {
                    let p = Rect::from_min_size(pos2(r.right() - 78.0, y + 5.0), vec2(73.0, 44.0));
                    if tap(ui, cx, p, Id::unique("paste")).0 {
                        cx.act(Action::Paste);
                    }
                    centred(ui.painter(), p.center(), "Paste", LABEL, ACCENT, 70.0);
                }
                y += 70.0;
                (label, action, filled) = ("Connect", Action::Connect, !self.address.trim().is_empty());
            }
            Some((base, info)) => {
                text(ui.painter(), pos2(x, y), &format!("Sign in to {}", info.server_name), TITLE, TEXT, w, 1);
                y += 38.0;
                let g = text(ui.painter(), pos2(x, y), &base, LABEL, TEXT_2, w - 80.0, 1);
                let change = Rect::from_min_size(pos2(g.right() + 4.0, y - 13.0), vec2(74.0, 44.0));
                if tap(ui, cx, change, Id::unique("change")).0 {
                    cx.act(Action::ChangeServer);
                }
                centred(ui.painter(), change.center(), "Change", LABEL, ACCENT, 70.0);
                y += 28.0;
                if base.starts_with("http://") {
                    icon(ui.painter(), pos2(x + 8.0, y + 9.0), ph::WARNING, 16.0, GOLD, false);
                    y = text(ui.painter(), pos2(x + 24.0, y), "Not encrypted. Others on this network could read your password.", CAPTION, GOLD, w - 24.0, 2).bottom() + 10.0;
                }
                let r = Rect::from_min_size(pos2(x, y), vec2(w, 54.0));
                if field(ui, r, "user", &mut self.user, "User name", false, 0.0) {
                    ui.memory_mut(|m| m.request_focus(Id::unique("password")));
                }
                entered = field(ui, r.translate(vec2(0.0, 64.0)), "password", &mut self.password, "Password", true, 0.0);
                y += 134.0;
                (label, action, filled) = ("Sign in", Action::SignIn, !self.user.trim().is_empty());
            }
        }
        let r = Rect::from_min_size(pos2(x, y), vec2(w, 52.0));
        if self.busy {
            ui.painter().rect_filled(r, 26.0, Color32::from_white_alpha(30));
            spinner(ui, r.center(), cx.time);
        } else {
            let pressed = button(ui, cx, r, label, None, if filled { Look::Primary } else { Look::Secondary }, Id::unique("login-go"));
            if (pressed || entered) && filled {
                ui.memory_mut(|m| m.stop_text_input());
                cx.act(action);
            }
        }
        if let Some(e) = &self.error {
            text(ui.painter(), pos2(x, r.bottom() + 16.0), e, LABEL, DANGER, w, 6);
        }
    }
}

/// Returns whether the keyboard's Enter was pressed.
fn field(ui: &mut Ui, rect: Rect, id: &str, value: &mut String, hint: &str, password: bool, reserve: f32) -> bool {
    let id = Id::unique(id);
    let focused = ui.memory(|m| m.has_focus(id));
    ui.painter().rect_filled(rect, 17.0, Color32::from_white_alpha(24));
    ui.painter().rect_stroke(rect, 17.0, Stroke::new(1.0, if focused { ACCENT } else { Color32::from_white_alpha(46) }), StrokeKind::Inside);
    let inner = Rect::from_min_max(rect.min + vec2(16.0, 0.0), rect.max - vec2(12.0 + reserve, 0.0));
    let edit = TextEdit::singleline(value).id(id).password(password).font(font(T(16.0, 22.0, Weight::Regular))).frame(egui::Frame::NONE).hint_text(hint).align(egui::Align2::LEFT_CENTER);
    let r = ui.put(inner, edit);
    // Consumed, or the next field would take the same key press as its own Enter.
    r.lost_focus() && ui.input_mut(|i| i.consume_key(Modifiers::NONE, Key::Enter))
}
