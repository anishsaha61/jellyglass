use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use chrono::{DateTime, Duration as Days, NaiveDate, SecondsFormat, Utc};
use serde_json::{json, Value};
use ureq::http::Method;

use crate::client::{ArrClient, SeriesMap, RELEASE_GRAB_TIMEOUT, RELEASE_SEARCH_TIMEOUT, TIMEOUT};
use crate::error::{ArrError, ErrorKind};
use crate::names::{episode_code, missing_summary};
use crate::parse::*;
use crate::types::*;

pub const MISSING_PAGE_SIZE: usize = 250;
/// Sonarr pages missing per episode: at most 8 × 250 = 2000 are grouped (same cap for Radarr movies).
pub const MISSING_MAX_PAGES: usize = 8;
pub const CALENDAR_DAYS_BEFORE: i64 = 7;
pub const CALENDAR_DAYS_AFTER: i64 = 30;

/// Season flags matching a monitor mode (Sonarr also applies `addOptions.monitor` itself).
pub fn seasons_for_monitor(seasons: &[Season], monitor: Monitor) -> Vec<(i64, bool)> {
    let real = seasons.iter().map(|s| s.season_number).filter(|n| *n > 0);
    let first = real.clone().min().unwrap_or(1);
    let last = real.max().unwrap_or(1);
    seasons
        .iter()
        .map(|s| {
            let n = s.season_number;
            let on = match monitor {
                Monitor::None => false,
                _ if n == 0 => false,
                Monitor::FirstSeason | Monitor::Pilot => n == first,
                Monitor::LatestSeason => n == last,
                _ => true,
            };
            (n, on)
        })
        .collect()
}

fn status_label(s: &str) -> &str {
    match s {
        "inCinemas" => "In cinemas",
        "released" => "Released",
        "announced" => "Announced",
        other => other,
    }
}

fn join_parts(parts: [Option<String>; 2]) -> String {
    parts
        .into_iter()
        .flatten()
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

fn timestamp(date: &str) -> Option<i64> {
    if let Ok(t) = DateTime::parse_from_rfc3339(date) {
        return Some(t.timestamp());
    }
    let day = NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    Some(day.and_hms_opt(0, 0, 0)?.and_utc().timestamp())
}

/// Lookup resources carry `id: 0` or none; POST bodies must not have one.
fn object_without_id(raw: &Value) -> serde_json::Map<String, Value> {
    let mut o = raw.as_object().cloned().unwrap_or_default();
    o.remove("id");
    o
}

impl ArrClient {
    fn expect(&self, service: Service) -> Result<(), ArrError> {
        if self.service() == service {
            Ok(())
        } else {
            Err(self.error(
                ErrorKind::Config,
                format!("This call needs a {} client.", service.label()),
            ))
        }
    }

    pub fn system_status(&self) -> Result<SystemStatus, ArrError> {
        let v = self.get("/system/status", &[])?;
        let version = text(&v, "version");
        let app = text(&v, "appName");
        if version.is_none() && app.is_none() {
            return Err(self.error(
                ErrorKind::BadResponse,
                "The reply has no version or appName, so this is probably not Radarr or Sonarr.",
            ));
        }
        Ok(SystemStatus {
            app_name: app.unwrap_or_else(|| self.service().label().into()),
            version: version.unwrap_or_else(|| "?".into()),
            instance_name: text(&v, "instanceName"),
        })
    }

    pub fn test_connection(&self) -> Result<ConnectionTest, ArrError> {
        let status = self.system_status()?;
        let expected = self.service().label().to_ascii_lowercase();
        let wrong_app = !status.app_name.to_ascii_lowercase().contains(&expected);
        Ok(ConnectionTest { status, wrong_app })
    }

    pub fn quality_profiles(&self) -> Result<Vec<QualityProfile>, ArrError> {
        let v = self.get("/qualityprofile", &[])?;
        Ok(list(&v)
            .iter()
            .filter_map(|p| {
                let id = int(p, "id").filter(|n| *n > 0)?;
                let name = text(p, "name").unwrap_or_else(|| format!("Profile {id}"));
                Some(QualityProfile { id, name })
            })
            .collect())
    }

    pub fn root_folders(&self) -> Result<Vec<RootFolder>, ArrError> {
        let v = self.get("/rootfolder", &[])?;
        Ok(list(&v)
            .iter()
            .filter_map(|f| {
                Some(RootFolder {
                    id: int(f, "id").unwrap_or(0),
                    path: text(f, "path")?,
                    free_space: f.get("freeSpace").and_then(Value::as_f64).map(|n| n as u64),
                    accessible: f.get("accessible").and_then(Value::as_bool),
                })
            })
            .collect())
    }

    /// Radarr. Results with an `id` are already in the library.
    pub fn lookup_movies(&self, term: &str) -> Result<Vec<Movie>, ArrError> {
        self.expect(Service::Radarr)?;
        let v = self.get("/movie/lookup", &[("term", term.to_string())])?;
        Ok(list(&v).iter().filter_map(parse_movie).collect())
    }

    /// Sonarr. Results with an `id` are already in the library.
    pub fn lookup_series(&self, term: &str) -> Result<Vec<Series>, ArrError> {
        self.expect(Service::Sonarr)?;
        let v = self.get("/series/lookup", &[("term", term.to_string())])?;
        Ok(list(&v).iter().filter_map(parse_series).collect())
    }

    pub fn add_movie(&self, movie: &Movie, o: &AddMovieOptions) -> Result<Movie, ArrError> {
        self.expect(Service::Radarr)?;
        let mut body = object_without_id(&movie.raw);
        body.insert("title".into(), json!(movie.title));
        body.insert("year".into(), json!(movie.year));
        body.insert("tmdbId".into(), json!(movie.tmdb_id));
        body.insert("qualityProfileId".into(), json!(o.quality_profile_id));
        body.insert("rootFolderPath".into(), json!(o.root_folder_path));
        body.insert("monitored".into(), json!(o.monitored));
        body.insert("minimumAvailability".into(), json!(o.minimum_availability));
        body.entry("images").or_insert_with(|| json!([]));
        body.insert(
            "addOptions".into(),
            json!({
                "searchForMovie": o.search && o.monitored,
                "monitor": if o.monitored { "movieOnly" } else { "none" },
            }),
        );
        let v = self.request(
            Method::POST,
            "/movie",
            &[],
            Some(&Value::Object(body)),
            TIMEOUT,
        )?;
        Ok(parse_movie(&v).unwrap_or_else(|| movie.clone()))
    }

    pub fn add_series(&self, series: &Series, o: &AddSeriesOptions) -> Result<Series, ArrError> {
        self.expect(Service::Sonarr)?;
        let mut body = object_without_id(&series.raw);
        let monitored = o.monitored && o.monitor != Monitor::None;
        let seasons: Vec<Value> = seasons_for_monitor(&series.seasons, o.monitor)
            .into_iter()
            .map(|(n, m)| json!({ "seasonNumber": n, "monitored": m }))
            .collect();
        // Sonarr v3 requires a language profile; v4 ignores it.
        let language = int(&series.raw, "languageProfileId").unwrap_or(1);
        body.insert("title".into(), json!(series.title));
        body.insert("tvdbId".into(), json!(series.tvdb_id));
        body.insert("qualityProfileId".into(), json!(o.quality_profile_id));
        body.insert("languageProfileId".into(), json!(language));
        body.insert("rootFolderPath".into(), json!(o.root_folder_path));
        body.insert("monitored".into(), json!(monitored));
        body.insert("seriesType".into(), json!(o.series_type));
        body.insert("seasonFolder".into(), json!(o.season_folder));
        body.insert("seasons".into(), Value::Array(seasons));
        body.entry("images").or_insert_with(|| json!([]));
        body.insert(
            "addOptions".into(),
            json!({
                "monitor": o.monitor,
                "searchForMissingEpisodes": o.search && monitored,
                "searchForCutoffUnmetEpisodes": false,
            }),
        );
        let v = self.request(
            Method::POST,
            "/series",
            &[],
            Some(&Value::Object(body)),
            TIMEOUT,
        )?;
        self.clear_series_cache();
        Ok(parse_series(&v).unwrap_or_else(|| series.clone()))
    }

    /// Fallback for replies without the embedded `series`. Failure is not an error.
    fn series_if(&self, needed: bool) -> Option<SeriesMap> {
        if !needed {
            return None;
        }
        if let Some(m) = self.cached_series() {
            return Some(m);
        }
        let v = self.get("/series", &[]).ok()?;
        let map: HashMap<i64, Series> = list(&v)
            .iter()
            .filter_map(parse_series)
            .filter_map(|s| Some((s.id?, s)))
            .collect();
        let map = Arc::new(map);
        self.store_series(map.clone());
        Some(map)
    }

    pub fn queue(&self) -> Result<Queue, ArrError> {
        let service = self.service();
        let mut q = vec![("page", "1".to_string()), ("pageSize", "100".into())];
        match service {
            Service::Radarr => q.extend([
                ("includeMovie", "true".into()),
                ("includeUnknownMovieItems", "false".into()),
            ]),
            Service::Sonarr => q.extend([
                ("includeSeries", "true".into()),
                ("includeEpisode", "true".into()),
                ("includeUnknownSeriesItems", "false".into()),
            ]),
        }
        let v = self.get("/queue", &q)?;
        let recs = records(&v);
        let need = service == Service::Sonarr
            && recs.iter().any(|r| {
                !r.get("series").is_some_and(Value::is_object) && int(r, "seriesId").is_some()
            });
        let lookup = self.series_if(need);
        let items: Vec<QueueItem> = recs
            .iter()
            .filter_map(|r| parse_queue_item(service, r, lookup.as_deref()))
            .collect();
        let total = int(&v, "totalRecords").map_or(items.len(), |n| n.max(0) as usize);
        Ok(Queue { items, total })
    }

    pub fn remove_from_queue(
        &self,
        id: i64,
        remove_from_client: bool,
        blocklist: bool,
    ) -> Result<(), ArrError> {
        let q = [
            ("removeFromClient", remove_from_client.to_string()),
            ("blocklist", blocklist.to_string()),
        ];
        self.request(Method::DELETE, &format!("/queue/{id}"), &q, None, TIMEOUT)?;
        Ok(())
    }

    /// All records of a paged endpoint up to the cap, and whether more remain.
    fn all_pages(
        &self,
        path: &str,
        extra: &[(&str, &str)],
    ) -> Result<(Vec<Value>, bool), ArrError> {
        let mut out = Vec::new();
        let mut total = 0;
        for page in 1..=MISSING_MAX_PAGES {
            let mut q = vec![
                ("page", page.to_string()),
                ("pageSize", MISSING_PAGE_SIZE.to_string()),
            ];
            q.extend(extra.iter().map(|(k, v)| (*k, v.to_string())));
            let v = self.get(path, &q)?;
            let got = records(&v);
            let empty = got.is_empty();
            out.extend_from_slice(got);
            total = int(&v, "totalRecords").map_or(out.len(), |n| n.max(0) as usize);
            if empty || out.len() >= total {
                break;
            }
        }
        let truncated = out.len() < total;
        Ok((out, truncated))
    }

    /// Sonarr: one entry per series, newest missing first. Radarr: one per movie.
    pub fn missing(&self) -> Result<Missing, ArrError> {
        match self.service() {
            Service::Sonarr => self.missing_series(),
            Service::Radarr => self.missing_movies(),
        }
    }

    fn missing_series(&self) -> Result<Missing, ArrError> {
        let extra = [
            ("includeSeries", "true"),
            ("sortKey", "airDateUtc"),
            ("sortDirection", "descending"),
            ("monitored", "true"),
        ];
        let (recs, truncated) = self.all_pages("/wanted/missing", &extra)?;
        // Pages can shift while we read them: drop repeats.
        let mut seen = HashSet::new();
        let eps: Vec<Episode> = recs
            .iter()
            .filter_map(parse_episode)
            .filter(|e| seen.insert(e.id))
            .collect();
        let lookup = self.series_if(
            eps.iter()
                .any(|e| e.series.is_none() && e.series_id.is_some()),
        );

        // Keyed by first appearance so the newest-first order survives grouping.
        let mut order: HashMap<i64, usize> = HashMap::new();
        let mut groups: BTreeMap<usize, Vec<Episode>> = BTreeMap::new();
        for e in eps {
            // Records without a series id cannot be grouped; key them by negated episode id.
            let key = e.series_id.unwrap_or(-e.id);
            let next = order.len();
            let slot = *order.entry(key).or_insert(next);
            groups.entry(slot).or_default().push(e);
        }
        let items: Vec<MissingEntry> = groups
            .into_values()
            .map(|g| {
                let series_id = g[0].series_id;
                let series = g
                    .iter()
                    .find_map(|e| e.series.as_ref())
                    .or_else(|| lookup.as_ref()?.get(&series_id?));
                let title =
                    series.map_or_else(|| "Unknown series".to_string(), |s| s.title.clone());
                let images = series.map(|s| s.images.clone()).unwrap_or_default();
                let date = g[0].air_date_utc.clone();
                let mut episodes: Vec<MissingEpisode> = g
                    .iter()
                    .map(|e| MissingEpisode {
                        id: e.id,
                        season_number: e.season_number,
                        episode_number: e.episode_number,
                        title: e.title.clone(),
                        air_date_utc: e.air_date_utc.clone(),
                    })
                    .collect();
                episodes.sort_by_key(|e| (e.season_number, e.episode_number));
                let refs: Vec<_> = episodes
                    .iter()
                    .map(|e| (e.season_number, e.episode_number))
                    .collect();
                MissingEntry {
                    service: Service::Sonarr,
                    id: series_id.unwrap_or(episodes[0].id),
                    series_id,
                    title,
                    subtitle: missing_summary(&refs),
                    episodes,
                    date,
                    images,
                }
            })
            .collect();
        Ok(Missing {
            total: items.len(),
            items,
            truncated,
        })
    }

    fn missing_movies(&self) -> Result<Missing, ArrError> {
        let extra = [
            ("sortKey", "movieMetadata.sortTitle"),
            ("sortDirection", "ascending"),
            ("monitored", "true"),
        ];
        // Radarr v5+ has /wanted/missing; older versions don't, so filter the movie list.
        let (movies, truncated) = match self.all_pages("/wanted/missing", &extra) {
            Ok((recs, truncated)) => (
                recs.iter().filter_map(parse_movie).collect::<Vec<_>>(),
                truncated,
            ),
            Err(e) if e.kind == ErrorKind::NotFound => {
                let all = self.get("/movie", &[])?;
                let movies = list(&all)
                    .iter()
                    .filter_map(parse_movie)
                    .filter(|m| {
                        m.monitored == Some(true)
                            && m.has_file != Some(true)
                            && m.is_available != Some(false)
                    })
                    .collect();
                (movies, false)
            }
            Err(e) => return Err(e),
        };
        let items: Vec<MissingEntry> = movies
            .into_iter()
            .filter_map(|m| {
                Some(MissingEntry {
                    service: Service::Radarr,
                    id: m.id?,
                    series_id: None,
                    subtitle: join_parts([
                        m.year.map(|y| y.to_string()),
                        m.status.as_deref().map(|s| status_label(s).to_string()),
                    ]),
                    title: m.title,
                    episodes: Vec::new(),
                    date: None,
                    images: m.images,
                })
            })
            .collect();
        Ok(Missing {
            total: items.len(),
            items,
            truncated,
        })
    }

    /// Events between `start` and `end` (inclusive), oldest first.
    pub fn calendar(
        &self,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> Result<Vec<CalendarEntry>, ArrError> {
        let iso = |t: DateTime<Utc>| t.to_rfc3339_opts(SecondsFormat::Millis, true);
        let service = self.service();
        let mut q = vec![
            ("start", iso(start)),
            ("end", iso(end)),
            ("unmonitored", "false".into()),
        ];
        if service == Service::Sonarr {
            q.push(("includeSeries", "true".into()));
        }
        let v = self.get("/calendar", &q)?;
        let mut out = Vec::new();
        match service {
            Service::Sonarr => {
                let eps: Vec<Episode> = list(&v).iter().filter_map(parse_episode).collect();
                let lookup = self.series_if(
                    eps.iter()
                        .any(|e| e.series.is_none() && e.series_id.is_some()),
                );
                for e in eps {
                    let Some(date) = e.air_date_utc else { continue };
                    let Some(ts) = timestamp(&date) else { continue };
                    let series = e
                        .series
                        .as_ref()
                        .or_else(|| lookup.as_ref()?.get(&e.series_id?));
                    out.push(CalendarEntry {
                        service,
                        key: format!("s{}", e.id),
                        title: series
                            .map_or_else(|| "Unknown series".to_string(), |s| s.title.clone()),
                        subtitle: join_parts([
                            Some(episode_code(e.season_number, e.episode_number)),
                            e.title,
                        ]),
                        date,
                        timestamp: ts,
                        has_file: e.has_file == Some(true),
                        images: series.map(|s| s.images.clone()).unwrap_or_default(),
                    });
                }
            }
            Service::Radarr => {
                for m in list(&v).iter().filter_map(parse_movie) {
                    let events = [
                        (&m.in_cinemas, "In cinemas"),
                        (&m.digital_release, "Digital release"),
                        (&m.physical_release, "Physical release"),
                    ];
                    for (date, label) in events {
                        let Some(date) = date else { continue };
                        let Some(ts) = timestamp(date) else { continue };
                        if ts < start.timestamp() || ts > end.timestamp() {
                            continue;
                        }
                        out.push(CalendarEntry {
                            service,
                            key: format!("m{}-{label}", m.id.or(m.tmdb_id).unwrap_or(0)),
                            title: m.title.clone(),
                            subtitle: join_parts([
                                Some(label.to_string()),
                                m.year.map(|y| y.to_string()),
                            ]),
                            date: date.clone(),
                            timestamp: ts,
                            has_file: m.has_file == Some(true),
                            images: m.images.clone(),
                        });
                    }
                }
            }
        }
        out.sort_by_key(|e| e.timestamp);
        Ok(out)
    }

    /// The default window: 7 days back to 30 days ahead of `today_start` (the user's local midnight).
    pub fn upcoming(&self, today_start: DateTime<Utc>) -> Result<Vec<CalendarEntry>, ArrError> {
        let start = today_start - Days::days(CALENDAR_DAYS_BEFORE);
        let end = today_start + Days::days(CALENDAR_DAYS_AFTER + 1);
        self.calendar(start, end)
    }

    pub fn command(&self, command: &Command) -> Result<CommandResult, ArrError> {
        let (service, body) = match command {
            Command::MoviesSearch(ids) => (
                Service::Radarr,
                json!({ "name": "MoviesSearch", "movieIds": ids }),
            ),
            Command::MissingMoviesSearch => {
                (Service::Radarr, json!({ "name": "MissingMoviesSearch" }))
            }
            Command::SeriesSearch(id) => (
                Service::Sonarr,
                json!({ "name": "SeriesSearch", "seriesId": id }),
            ),
            Command::SeasonSearch {
                series_id,
                season_number,
            } => (
                Service::Sonarr,
                json!({ "name": "SeasonSearch", "seriesId": series_id, "seasonNumber": season_number }),
            ),
            Command::EpisodeSearch(ids) => (
                Service::Sonarr,
                json!({ "name": "EpisodeSearch", "episodeIds": ids }),
            ),
            Command::MissingEpisodeSearch => {
                (Service::Sonarr, json!({ "name": "MissingEpisodeSearch" }))
            }
        };
        self.expect(service)?;
        let v = self.request(Method::POST, "/command", &[], Some(&body), TIMEOUT)?;
        Ok(CommandResult {
            id: int(&v, "id"),
            name: text(&v, "name"),
            status: text(&v, "status"),
        })
    }

    /// The library movie matching external ids, if any.
    pub fn find_movie(
        &self,
        tmdb_id: Option<i64>,
        imdb_id: Option<&str>,
    ) -> Result<Option<Movie>, ArrError> {
        self.expect(Service::Radarr)?;
        if let Some(tmdb) = tmdb_id {
            let v = self.get("/movie", &[("tmdbId", tmdb.to_string())])?;
            let found = if v.is_array() {
                // Older builds ignore the filter, so match here.
                list(&v)
                    .iter()
                    .filter_map(parse_movie)
                    .find(|m| m.id.is_some() && m.tmdb_id == Some(tmdb))
            } else {
                parse_movie(&v).filter(|m| m.id.is_some() && m.tmdb_id == Some(tmdb))
            };
            if found.is_some() {
                return Ok(found);
            }
        }
        if let Some(imdb) = imdb_id.filter(|s| !s.is_empty()) {
            match self.get("/movie/lookup/imdb", &[("imdbId", imdb.to_string())]) {
                Ok(v) => {
                    let one = v.as_array().map_or(Some(&v), |a| a.first());
                    return Ok(one.and_then(parse_movie).filter(|m| m.id.is_some()));
                }
                Err(e) if matches!(e.kind, ErrorKind::NotFound | ErrorKind::Http) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(None)
    }

    /// The library series matching external ids, if any.
    pub fn find_series(
        &self,
        tvdb_id: Option<i64>,
        imdb_id: Option<&str>,
        tmdb_id: Option<i64>,
    ) -> Result<Option<Series>, ArrError> {
        self.expect(Service::Sonarr)?;
        let imdb = imdb_id.filter(|s| !s.is_empty());
        if tvdb_id.is_none() && imdb.is_none() && tmdb_id.is_none() {
            return Ok(None);
        }
        let q: Vec<(&str, String)> = tvdb_id
            .map(|t| ("tvdbId", t.to_string()))
            .into_iter()
            .collect();
        let v = self.get("/series", &q)?;
        Ok(list(&v)
            .iter()
            .filter_map(parse_series)
            .filter(|s| s.id.is_some())
            .find(|s| match tvdb_id {
                Some(t) => s.tvdb_id == Some(t),
                None => {
                    (imdb.is_some() && s.imdb_id.as_deref() == imdb)
                        || (tmdb_id.is_some() && s.tmdb_id == tmdb_id)
                }
            }))
    }

    fn put_movie(&self, movie: &Movie, raw: Value) -> Result<Movie, ArrError> {
        let id = movie
            .id
            .ok_or_else(|| self.error(ErrorKind::Config, "Movie is not in Radarr."))?;
        let v = self.request(
            Method::PUT,
            &format!("/movie/{id}"),
            &[],
            Some(&raw),
            TIMEOUT,
        )?;
        Ok(parse_movie(&v)
            .or_else(|| parse_movie(&raw))
            .unwrap_or_else(|| movie.clone()))
    }

    fn put_series(&self, series: &Series, raw: Value) -> Result<Series, ArrError> {
        let id = series
            .id
            .ok_or_else(|| self.error(ErrorKind::Config, "Series is not in Sonarr."))?;
        let v = self.request(
            Method::PUT,
            &format!("/series/{id}"),
            &[],
            Some(&raw),
            TIMEOUT,
        )?;
        self.clear_series_cache();
        Ok(parse_series(&v)
            .or_else(|| parse_series(&raw))
            .unwrap_or_else(|| series.clone()))
    }

    pub fn set_movie_monitored(&self, movie: &Movie, monitored: bool) -> Result<Movie, ArrError> {
        self.expect(Service::Radarr)?;
        let mut raw = movie.raw.clone();
        if let Some(o) = raw.as_object_mut() {
            o.insert("monitored".into(), json!(monitored));
        }
        self.put_movie(movie, raw)
    }

    pub fn set_series_monitored(
        &self,
        series: &Series,
        monitored: bool,
    ) -> Result<Series, ArrError> {
        self.expect(Service::Sonarr)?;
        let mut raw = series.raw.clone();
        if let Some(o) = raw.as_object_mut() {
            o.insert("monitored".into(), json!(monitored));
        }
        self.put_series(series, raw)
    }

    pub fn set_season_monitored(
        &self,
        series: &Series,
        season_number: i64,
        monitored: bool,
    ) -> Result<Series, ArrError> {
        self.expect(Service::Sonarr)?;
        let mut raw = series.raw.clone();
        if let Some(seasons) = raw.get_mut("seasons").and_then(Value::as_array_mut) {
            for s in seasons {
                if int(s, "seasonNumber") == Some(season_number) {
                    if let Some(o) = s.as_object_mut() {
                        o.insert("monitored".into(), json!(monitored));
                    }
                }
            }
        }
        self.put_series(series, raw)
    }

    /// Removes a movie (Radarr) or series (Sonarr). Confirm with the user first.
    pub fn delete_media(&self, id: i64, delete_files: bool) -> Result<(), ArrError> {
        let kind = match self.service() {
            Service::Radarr => "movie",
            Service::Sonarr => "series",
        };
        let q = [
            ("deleteFiles", delete_files.to_string()),
            ("addImportExclusion", "false".into()),
            ("addImportListExclusion", "false".into()),
        ];
        self.request(Method::DELETE, &format!("/{kind}/{id}"), &q, None, TIMEOUT)?;
        self.clear_series_cache();
        Ok(())
    }

    /// Interactive search. Asks every indexer, so it can take up to 90 s; run it off the UI thread and discard a late result.
    pub fn releases(&self, target: ReleaseTarget) -> Result<Vec<Release>, ArrError> {
        self.expect(target.service())?;
        let q: Vec<(&str, String)> = match target {
            ReleaseTarget::Movie { movie_id } => vec![("movieId", movie_id.to_string())],
            ReleaseTarget::Episode { episode_id } => vec![("episodeId", episode_id.to_string())],
            ReleaseTarget::Season {
                series_id,
                season_number,
            } => vec![
                ("seriesId", series_id.to_string()),
                ("seasonNumber", season_number.to_string()),
            ],
        };
        let v = self.request(Method::GET, "/release", &q, None, RELEASE_SEARCH_TIMEOUT)?;
        Ok(records(&v)
            .iter()
            .enumerate()
            .filter_map(|(i, r)| parse_release(r, i))
            .collect())
    }

    /// Sends one release to the download client. Only call from a deliberate tap.
    pub fn grab(&self, release: &Release) -> Result<(), ArrError> {
        let body = json!({ "guid": release.guid, "indexerId": release.indexer_id });
        self.request(
            Method::POST,
            "/release",
            &[],
            Some(&body),
            RELEASE_GRAB_TIMEOUT,
        )?;
        Ok(())
    }

    /// Sonarr: a series' episodes in order (for the episode picker).
    pub fn episodes(&self, series_id: i64) -> Result<Vec<Episode>, ArrError> {
        self.expect(Service::Sonarr)?;
        let v = self.get("/episode", &[("seriesId", series_id.to_string())])?;
        let mut out: Vec<Episode> = list(&v).iter().filter_map(parse_episode).collect();
        out.sort_by_key(|e| (e.season_number, e.episode_number));
        Ok(out)
    }
}
