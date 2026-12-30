//! Adding a film to Radarr or a series to Sonarr.

use super::requests::{poster_art, trouble, year_of};
use crate::{theme::*, widgets::*, Cx};
use egui::{pos2, vec2, Id, Rect, Ui};
use jellyglass_app::{
    arr::{format::bytes, ActionState, AddMovieOptions, AddSeriesOptions, Monitor, Service},
    AddChoices, ArrAction, Media, Msg, State,
};

#[derive(Default)]
pub struct Add {
    /// What the options are for; another title starts from the defaults again.
    of: Option<(Service, String)>,
    movie: Option<AddMovieOptions>,
    series: Option<AddSeriesOptions>,
}

const AVAILABILITY: [(&str, &str); 3] = [("announced", "Announced"), ("inCinemas", "In cinemas"), ("released", "Released")];
const TYPES: [(&str, &str); 3] = [("standard", "Standard"), ("daily", "Daily"), ("anime", "Anime")];
const MONITOR: [(Monitor, &str); 8] = [
    (Monitor::All, "All episodes"),
    (Monitor::Future, "Future"),
    (Monitor::Missing, "Missing"),
    (Monitor::Existing, "Existing"),
    (Monitor::FirstSeason, "First season"),
    (Monitor::LatestSeason, "Latest season"),
    (Monitor::Pilot, "Pilot"),
    (Monitor::None, "None"),
];

/// The last choice if it still exists on the server, else the server's first.
fn place(c: &AddChoices, last: Option<(i64, &str)>) -> Option<(i64, String)> {
    let profile = last.map(|l| l.0).filter(|id| c.profiles.iter().any(|p| p.id == *id)).or(c.profiles.first().map(|p| p.id))?;
    let folder = last.map(|l| l.1).filter(|path| c.folders.iter().any(|f| f.path == *path)).or(c.folders.first().map(|f| f.path.as_str()))?;
    Some((profile, folder.to_owned()))
}

fn movie_defaults(c: &AddChoices, last: Option<&AddMovieOptions>) -> Option<AddMovieOptions> {
    let (quality_profile_id, root_folder_path) = place(c, last.map(|l| (l.quality_profile_id, l.root_folder_path.as_str())))?;
    let base = last.cloned().unwrap_or(AddMovieOptions { quality_profile_id, root_folder_path: String::new(), monitored: true, minimum_availability: "released".into(), search: true });
    Some(AddMovieOptions { quality_profile_id, root_folder_path, ..base })
}

fn series_defaults(c: &AddChoices, last: Option<&AddSeriesOptions>, own_type: Option<&str>) -> Option<AddSeriesOptions> {
    let (quality_profile_id, root_folder_path) = place(c, last.map(|l| (l.quality_profile_id, l.root_folder_path.as_str())))?;
    let base = last.cloned().unwrap_or(AddSeriesOptions { quality_profile_id, root_folder_path: String::new(), monitored: true, monitor: Monitor::All, series_type: String::new(), season_folder: true, search: true });
    // The type belongs to the series, not to the user's habits.
    Some(AddSeriesOptions { quality_profile_id, root_folder_path, series_type: own_type.unwrap_or("standard").to_owned(), ..base })
}

fn group<T: PartialEq + Clone>(ui: &Ui, cx: &mut Cx, y: f32, name: &str, all: &[(T, String)], now: &mut T) -> f32 {
    let s = ui.max_rect();
    text(ui.painter(), pos2(s.left() + MARGIN, y), name, LABEL, TEXT_2, 300.0, 1);
    let labels: Vec<&String> = all.iter().map(|a| &a.1).collect();
    let (y, chosen) = choices(ui, cx, y + 26.0, &labels, all.iter().position(|a| a.0 == *now), cx.page.with(name));
    if let Some(i) = chosen {
        *now = all[i].0.clone();
    }
    y + 20.0
}

fn named<T: Clone>(all: &[(T, &str)]) -> Vec<(T, String)> {
    all.iter().map(|(v, n)| (v.clone(), (*n).to_owned())).collect()
}

fn toggle(ui: &Ui, cx: &mut Cx, y: f32, label: &str, on: &mut bool) -> f32 {
    let s = ui.max_rect();
    let r = Rect::from_min_size(pos2(s.left() + MARGIN, y), vec2(s.width() - 2.0 * MARGIN, SWITCH_ROW));
    if switch(ui, cx, r, label, *on, cx.page.with(label)) {
        *on = !*on;
    }
    r.bottom()
}

impl Add {
    pub(crate) fn draw(&mut self, ui: &Ui, cx: &mut Cx, s: &State, service: Service, index: usize, top: f32) -> f32 {
        let screen = ui.max_rect();
        let left = screen.left() + MARGIN;
        let w = screen.width() - 2.0 * MARGIN;
        let server = s.requests.server(service);
        let mut y = top + cx.insets.top + 78.0;
        let Some(media) = server.lookup.value.as_ref().and_then(|l| l.get(index)) else {
            return note(ui, y, "This is no longer in the search results.");
        };
        let art = poster_art(service, media);
        cx.wallpaper = art.clone();
        picture(ui, cx, Rect::from_min_size(pos2(left, y), vec2(104.0, 156.0)), art, 13.0);
        let (tx, tw) = (left + 120.0, w - 120.0);
        let t = text(ui.painter(), pos2(tx, y), media.title(), HEADING, TEXT, tw, 3);
        let mut ty = t.bottom() + 2.0;
        if let Some(year) = year_of(media) {
            ty = text(ui.painter(), pos2(tx, ty), &year.to_string(), LABEL, TEXT_2, tw, 1).bottom() + 4.0;
        }
        let overview = match media {
            Media::Movie(m) => m.overview.as_deref(),
            Media::Series(x) => x.overview.as_deref(),
        };
        let rows = ((y + 156.0 - ty) / CAPTION.1).floor().max(1.0) as usize;
        text(ui.painter(), pos2(tx, ty), overview.unwrap_or_default(), CAPTION, TEXT_2, tw, rows);
        y += 180.0;

        let Some(choices) = &server.choices.value else {
            if server.choices.error.is_some() {
                return trouble(ui, y, service, &server.choices);
            }
            spinner(ui, pos2(screen.center().x, y + 30.0), cx.time);
            return y + 80.0;
        };
        let of = Some((service, media.title().to_owned()));
        if self.of != of || (self.movie.is_none() && self.series.is_none()) {
            self.of = of;
            (self.movie, self.series) = match media {
                Media::Movie(_) => (movie_defaults(choices, s.settings.add_movie.as_ref()), None),
                Media::Series(x) => (None, series_defaults(choices, s.settings.add_series.as_ref(), x.series_type.as_deref())),
            };
        }
        let profiles: Vec<_> = choices.profiles.iter().map(|p| (p.id, p.name.clone())).collect();
        let folders: Vec<_> = choices.folders.iter().map(|f| (f.path.clone(), f.free_space.map_or_else(|| f.path.clone(), |n| format!("{} \u{00b7} {} free", f.path, bytes(n))))).collect();
        let action = match (media, &mut self.movie, &mut self.series) {
            (Media::Movie(m), Some(o), _) => {
                y = group(ui, cx, y, "Quality", &profiles, &mut o.quality_profile_id);
                y = group(ui, cx, y, "Folder", &folders, &mut o.root_folder_path);
                let mut availability = AVAILABILITY.iter().map(|a| a.0).find(|a| *a == o.minimum_availability).unwrap_or("released");
                y = group(ui, cx, y, "Search once it is", &named(&AVAILABILITY), &mut availability);
                o.minimum_availability = availability.into();
                y = toggle(ui, cx, y, "Monitor", &mut o.monitored);
                if o.monitored {
                    y = toggle(ui, cx, y, "Search now", &mut o.search);
                }
                ArrAction::AddMovie(m.clone(), o.clone())
            }
            (Media::Series(x), _, Some(o)) => {
                y = group(ui, cx, y, "Quality", &profiles, &mut o.quality_profile_id);
                y = group(ui, cx, y, "Folder", &folders, &mut o.root_folder_path);
                y = group(ui, cx, y, "Monitor", &named(&MONITOR), &mut o.monitor);
                let mut kind = TYPES.iter().map(|t| t.0).find(|t| *t == o.series_type).unwrap_or("standard");
                y = group(ui, cx, y, "Type", &named(&TYPES), &mut kind);
                o.series_type = kind.into();
                o.monitored = o.monitor != Monitor::None;
                y = toggle(ui, cx, y, "Season folders", &mut o.season_folder);
                if o.monitored {
                    y = toggle(ui, cx, y, "Search now", &mut o.search);
                }
                ArrAction::AddSeries(x.clone(), o.clone())
            }
            _ => return note(ui, y, &format!("{} has no quality profile or no root folder yet.", service.label())),
        };
        y += 16.0;
        let r = Rect::from_min_size(pos2(left, y), vec2(w, 52.0));
        match s.requests.sent.state(&action.key(service)) {
            Some(ActionState::Pending) => spinner(ui, r.center(), cx.time),
            _ => {
                if button(ui, cx, r, &format!("Add to {}", service.label()), None, Look::Primary, Id::unique("add-go")) {
                    cx.send(Msg::Arr(service, action));
                }
            }
        }
        r.bottom() + 30.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jellyglass_app::arr::{QualityProfile, RootFolder};

    #[test]
    fn last_choices_are_kept_only_while_the_server_has_them() {
        let c = AddChoices {
            profiles: vec![QualityProfile { id: 1, name: "Any".into() }, QualityProfile { id: 4, name: "HD".into() }],
            folders: vec![RootFolder { id: 1, path: "/a".into(), free_space: None, accessible: None }],
        };
        let first = movie_defaults(&c, None).unwrap();
        assert_eq!((first.quality_profile_id, first.root_folder_path.as_str(), first.monitored, first.search), (1, "/a", true, true));
        let last = AddMovieOptions { quality_profile_id: 4, root_folder_path: "/gone".into(), search: false, ..first };
        let next = movie_defaults(&c, Some(&last)).unwrap();
        assert_eq!((next.quality_profile_id, next.root_folder_path.as_str(), next.search), (4, "/a", false));
        assert!(movie_defaults(&AddChoices::default(), None).is_none());
        assert_eq!(series_defaults(&c, None, Some("anime")).unwrap().series_type, "anime");
    }
}
