use crate::{theme::*, widgets::*, Action, Cx};
use egui::{pos2, vec2, Rect, Ui};

pub fn draw(ui: &Ui, cx: &mut Cx, top: f32) -> f32 {
    let s = ui.max_rect();
    let (left, w) = (s.left() + MARGIN, s.width() - 2.0 * MARGIN);
    let mut y = top + cx.insets.top + 74.0;
    text(ui.painter(), pos2(left, y), "Settings", LARGE_TITLE, TEXT, w, 1);
    y += 60.0;
    let Some(session) = cx.session.clone() else { return y };
    let encrypted = session.server_url.starts_with("https://");
    let rows = [
        ("Signed in as", session.user_name),
        ("Server", session.server_name),
        ("Address", session.server_url),
        ("Connection", if encrypted { "Encrypted".into() } else { "Not encrypted".into() }),
        ("App version", cx.version.clone()),
    ];
    let card = Rect::from_min_size(pos2(left, y), vec2(w, rows.len() as f32 * 52.0));
    ui.painter().rect_filled(card, 20.0, FILL);
    for (i, (name, value)) in rows.iter().enumerate() {
        let ry = y + i as f32 * 52.0;
        if i > 0 {
            ui.painter().hline(egui::Rangef::new(left + 16.0, left + w), ry, egui::Stroke::new(0.7, egui::Color32::from_white_alpha(26)));
        }
        text(ui.painter(), pos2(left + 16.0, ry + 15.0), name, BODY, TEXT_2, 130.0, 1);
        let g = layout(ui.painter(), value, BODY, TEXT, w - 150.0, 1);
        ui.painter().galley(pos2(left + w - 16.0 - g.size().x, ry + 15.0), g, TEXT);
    }
    y = card.bottom() + 24.0;
    if button(ui, cx, Rect::from_min_size(pos2(left, y), vec2(w, 50.0)), "Sign out", None, Look::Danger, ui.scope_id().with("sign-out")) {
        cx.act(Action::AskSignOut);
    }
    y + 70.0
}
