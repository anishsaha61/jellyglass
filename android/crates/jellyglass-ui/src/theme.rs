//! Fonts, colours and the few text helpers every screen uses.

use egui::{
    epaint::text::{FontData, FontDefinitions, LayoutJob, TextFormat, TextWrapping},
    Color32, FontFamily, FontId, Painter, Pos2, Rect,
};
use std::{path::PathBuf, sync::Arc};

pub const TEXT: Color32 = Color32::WHITE;
pub const TEXT_2: Color32 = Color32::from_rgba_premultiplied(190, 190, 190, 190);
pub const TEXT_3: Color32 = Color32::from_rgba_premultiplied(140, 140, 140, 140);
pub const ACCENT: Color32 = Color32::from_rgb(138, 180, 255);
pub const ON_ACCENT: Color32 = Color32::from_rgb(9, 14, 26);
pub const GOLD: Color32 = Color32::from_rgb(255, 200, 92);
pub const FILL: Color32 = Color32::from_rgba_premultiplied(30, 30, 30, 30);
/// Behind text that belongs together.
pub const PANE: Color32 = Color32::from_rgba_premultiplied(20, 20, 21, 20);
/// The accent, readable on glass that is tinted with it.
pub const LIT: Color32 = Color32::from_rgb(190, 214, 255);
pub const DANGER: Color32 = Color32::from_rgb(255, 158, 149);
/// On glass tinted red.
pub const ON_DANGER: Color32 = Color32::from_rgb(255, 208, 203);
pub const MARGIN: f32 = 18.0;

#[derive(Clone, Copy, PartialEq)]
pub enum Weight {
    Regular,
    Semi,
    Bold,
}

/// A text style: size, line height, weight.
#[derive(Clone, Copy)]
pub struct T(pub f32, pub f32, pub Weight);

pub const LARGE_TITLE: T = T(32.0, 38.0, Weight::Bold);
pub const TITLE: T = T(26.0, 31.0, Weight::Bold);
pub const HEADING: T = T(20.0, 25.0, Weight::Bold);
pub const BODY: T = T(15.0, 22.0, Weight::Regular);
pub const BODY_SEMI: T = T(15.0, 21.0, Weight::Semi);
pub const LABEL: T = T(13.5, 18.0, Weight::Semi);
pub const CAPTION: T = T(12.5, 17.0, Weight::Regular);
pub const QUALITY: T = T(10.0, 13.0, Weight::Bold);
pub const TAB: T = T(11.0, 14.0, Weight::Semi);

fn family(w: Weight) -> FontFamily {
    match w {
        Weight::Regular => FontFamily::Proportional,
        Weight::Semi => FontFamily::Name("semi".into()),
        Weight::Bold => FontFamily::Name("bold".into()),
    }
}

/// `system` are font files for scripts Inter lacks (Devanagari, Bengali, CJK...), taken from the
/// phone. Missing files are skipped.
pub fn install(ctx: &egui::Context, system: &[PathBuf]) {
    let mut fonts = FontDefinitions::empty();
    let mut add = |name: &str, data: FontData| {
        fonts.font_data.insert(name.into(), Arc::new(data));
        name.to_string()
    };
    let regular = add("inter", FontData::from_static(include_bytes!("../assets/Inter-Regular.otf")));
    let semi = add("inter-semi", FontData::from_static(include_bytes!("../assets/Inter-SemiBold.otf")));
    let bold = add("inter-bold", FontData::from_static(include_bytes!("../assets/Inter-Bold.otf")));
    let line = add("icons", FontData::from_static(egui_phosphor::Variant::Regular.font_bytes()));
    let fill = add("icons-fill", FontData::from_static(egui_phosphor::Variant::Fill.font_bytes()));
    let extra: Vec<String> = system.iter().filter_map(|p| Some(add(&p.to_string_lossy(), FontData::from_owned(std::fs::read(p).ok()?)))).collect();

    let with_fallback = |first: &String| std::iter::once(first.clone()).chain(extra.iter().cloned()).collect::<Vec<_>>();
    fonts.families.insert(FontFamily::Proportional, with_fallback(&regular));
    fonts.families.insert(FontFamily::Monospace, with_fallback(&regular));
    fonts.families.insert(family(Weight::Semi), with_fallback(&semi));
    fonts.families.insert(family(Weight::Bold), with_fallback(&bold));
    fonts.families.insert(FontFamily::Name("icons".into()), vec![line]);
    fonts.families.insert(FontFamily::Name("icons-fill".into()), vec![fill]);
    ctx.set_fonts(fonts);

    ctx.set_theme(egui::Theme::Dark);
    ctx.all_styles_mut(|s| {
        s.interaction.selectable_labels = false;
        s.visuals.override_text_color = Some(TEXT);
        s.visuals.selection.bg_fill = ACCENT.gamma_multiply(0.45);
        s.visuals.text_cursor.stroke = egui::Stroke::new(2.0, ACCENT);
    });
    // A finger is less steady than a mouse; must match the slop in scroll.rs.
    ctx.options_mut(|o| {
        o.input_options.max_click_dist = crate::scroll::SLOP;
        // Measured between frames: a short tap during one slow frame must still count.
        o.input_options.max_click_duration = 2.0;
    });
}

pub fn font(t: T) -> FontId {
    FontId::new(t.0, family(t.2))
}

/// Draw text, wrapped to `width` and cut to `rows` with an ellipsis. Returns the used area.
pub fn text(p: &Painter, pos: Pos2, s: &str, t: T, color: Color32, width: f32, rows: usize) -> Rect {
    let galley = layout(p, s, t, color, width, rows);
    let rect = Rect::from_min_size(pos, galley.size());
    p.galley(pos, galley, color);
    rect
}

pub fn layout(p: &Painter, s: &str, t: T, color: Color32, width: f32, rows: usize) -> Arc<egui::Galley> {
    let format = TextFormat { font_id: font(t), color, line_height: Some(t.1), ..Default::default() };
    let mut job = LayoutJob::single_section(s.to_owned(), format);
    job.wrap = TextWrapping { max_width: width.max(1.0), max_rows: rows.max(1), break_anywhere: rows <= 1, overflow_character: Some('\u{2026}') };
    p.layout_job(job)
}

/// Text centred on a point, one line.
pub fn centred(p: &Painter, centre: Pos2, s: &str, t: T, color: Color32, width: f32) -> Rect {
    let galley = layout(p, s, t, color, width, 1);
    let rect = Rect::from_center_size(centre, galley.size());
    p.galley(rect.min, galley, color);
    rect
}

pub fn icon(p: &Painter, centre: Pos2, glyph: &str, size: f32, color: Color32, filled: bool) {
    let family = FontFamily::Name(if filled { "icons-fill" } else { "icons" }.into());
    let galley = p.layout_no_wrap(glyph.into(), FontId::new(size, family), color);
    // Centre the drawn glyph, not its line box.
    let ink = galley.mesh_bounds;
    p.galley(centre - ink.center().to_vec2(), galley, color);
}

pub fn scaled(rect: Rect, k: f32) -> Rect {
    Rect::from_center_size(rect.center(), rect.size() * k)
}
