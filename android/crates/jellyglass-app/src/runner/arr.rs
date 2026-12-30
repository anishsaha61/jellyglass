//! Radarr and Sonarr calls behind [`ArrQuery`] and [`ArrAction`].

use super::jellyfin::ProviderIds;
use crate::{
    error::AppError,
    msg::{ArrAction, ArrData, ArrQuery},
    state::{AddChoices, Media},
};
use chrono::{DateTime, Local, NaiveTime, Utc};
use jellyglass_arr::{ArrClient, ArrError, Service};

fn movie(m: jellyglass_arr::Movie) -> Media {
    Media::Movie(Box::new(m))
}

fn series(s: jellyglass_arr::Series) -> Media {
    Media::Series(Box::new(s))
}

fn midnight() -> DateTime<Utc> {
    let now = Local::now();
    // A clock change can skip midnight; "now" is close enough then.
    now.with_time(NaiveTime::MIN)
        .earliest()
        .unwrap_or(now)
        .to_utc()
}

/// `ids` is only called for `Managed`.
pub(super) fn fetch(
    c: &ArrClient,
    q: &ArrQuery,
    ids: impl FnOnce(&str) -> Result<ProviderIds, AppError>,
) -> Result<ArrData, AppError> {
    let radarr = c.service() == Service::Radarr;
    Ok(match q {
        ArrQuery::Queue => ArrData::Queue(c.queue()?),
        ArrQuery::Missing => ArrData::Missing(c.missing()?),
        ArrQuery::Calendar => ArrData::Calendar(c.upcoming(midnight())?),
        ArrQuery::Lookup(term) if radarr => {
            ArrData::Lookup(c.lookup_movies(term)?.into_iter().map(movie).collect())
        }
        ArrQuery::Lookup(term) => {
            ArrData::Lookup(c.lookup_series(term)?.into_iter().map(series).collect())
        }
        ArrQuery::Choices => ArrData::Choices(AddChoices {
            profiles: c.quality_profiles()?,
            folders: c.root_folders()?,
        }),
        ArrQuery::Releases(target) => ArrData::Releases(c.releases(*target).map_err(|e| {
            let ex = e.explain_search();
            let mut out = AppError::from(e);
            out.message = ex.title;
            out.detail = ex.detail;
            out
        })?),
        ArrQuery::Episodes { series_id } => ArrData::Episodes(c.episodes(*series_id)?),
        ArrQuery::Managed { item_id } => {
            let ids = ids(item_id)?;
            ArrData::Managed(if radarr {
                c.find_movie(ids.number("Tmdb"), ids.get("Imdb"))?
                    .map(movie)
            } else {
                c.find_series(ids.number("Tvdb"), ids.get("Imdb"), ids.number("Tmdb"))?
                    .map(series)
            })
        }
    })
}

pub(super) fn act(c: &ArrClient, a: &ArrAction) -> Result<(), AppError> {
    let done: Result<(), ArrError> = match a {
        ArrAction::AddMovie(m, o) => c.add_movie(m, o).map(|_| ()),
        ArrAction::AddSeries(s, o) => c.add_series(s, o).map(|_| ()),
        ArrAction::Command(cmd) => c.command(cmd).map(|_| ()),
        ArrAction::Grab(r) => {
            return c.grab(r).map_err(|e| {
                let message = e.explain_grab();
                AppError {
                    message,
                    ..AppError::from(e)
                }
            })
        }
        ArrAction::RemoveFromQueue {
            id,
            remove_from_client,
            blocklist,
        } => c.remove_from_queue(*id, *remove_from_client, *blocklist),
        ArrAction::SetMonitored {
            media: Media::Movie(m),
            monitored,
        } => c.set_movie_monitored(m, *monitored).map(|_| ()),
        ArrAction::SetMonitored {
            media: Media::Series(s),
            monitored,
        } => c.set_series_monitored(s, *monitored).map(|_| ()),
        ArrAction::SetSeasonMonitored {
            series,
            season,
            monitored,
        } => c
            .set_season_monitored(series, *season, *monitored)
            .map(|_| ()),
        ArrAction::Delete { id, delete_files } => c.delete_media(*id, *delete_files),
    };
    Ok(done?)
}
