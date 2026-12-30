use super::title;
use crate::{theme::*, widgets::*, Cx};
use egui::{pos2, vec2, Rect, Ui};
use jellyglass_app::{Msg, Overlay, Settings, State};

const ROW: f32 = 52.0;

pub(crate) fn draw(ui: &Ui, cx: &mut Cx, s: &State, top: f32) -> f32 {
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
