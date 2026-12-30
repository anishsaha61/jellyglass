//! Defensive parsing: v3, v4 and v5 differ in small ways (paging, quality nesting, missing fields).

use std::collections::HashMap;

use serde_json::Value;

use crate::names::{episode_code, multi_episode_label, season_from_release, series_from_release};
use crate::types::*;

pub(crate) fn text(v: &Value, key: &str) -> Option<String> {
    match v.get(key)? {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn float(v: &Value, key: &str) -> Option<f64> {
    match v.get(key)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|f| f.is_finite())
}

pub(crate) fn int(v: &Value, key: &str) -> Option<i64> {
    float(v, key).map(|f| f as i64)
}

fn size(v: &Value, key: &str) -> Option<u64> {
    float(v, key).filter(|f| *f >= 0.0).map(|f| f as u64)
}

fn flag(v: &Value, key: &str) -> Option<bool> {
    v.get(key)?.as_bool()
}

fn positive(v: Option<i64>) -> Option<i64> {
    v.filter(|n| *n > 0)
}

pub(crate) fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

/// Paged endpoints return `{records}`, some builds a bare array.
pub(crate) fn records(v: &Value) -> &[Value] {
    match v.get("records") {
        Some(r) => list(r),
        None => list(v),
    }
}

fn images(v: &Value) -> Vec<Image> {
    v.get("images")
        .map(list)
        .unwrap_or_default()
        .iter()
        .map(|i| Image {
            cover_type: text(i, "coverType").unwrap_or_else(|| "unknown".into()),
            url: text(i, "url"),
            remote_url: text(i, "remoteUrl"),
        })
        .filter(|i| i.url.is_some() || i.remote_url.is_some())
        .collect()
}

/// v3/v4/v5 nest the name as `quality.quality.name`.
fn quality_name(v: &Value) -> Option<String> {
    let q = v.get("quality")?;
    match q.get("quality") {
        Some(inner) if inner.is_object() => text(inner, "name"),
        _ => text(q, "name"),
    }
}

pub fn parse_movie(v: &Value) -> Option<Movie> {
    let title = text(v, "title")?;
    let movie_file = v
        .get("movieFile")
        .filter(|f| f.is_object())
        .map(|f| MovieFile {
            quality: quality_name(f),
            size: size(f, "size"),
            relative_path: text(f, "relativePath"),
        });
    Some(Movie {
        id: positive(int(v, "id")),
        title,
        year: positive(int(v, "year")),
        tmdb_id: positive(int(v, "tmdbId")),
        imdb_id: text(v, "imdbId"),
        overview: text(v, "overview"),
        images: images(v),
        monitored: flag(v, "monitored"),
        has_file: flag(v, "hasFile").or(movie_file.as_ref().map(|_| true)),
        is_available: flag(v, "isAvailable"),
        status: text(v, "status"),
        size_on_disk: size(v, "sizeOnDisk").or_else(|| size(v.get("statistics")?, "sizeOnDisk")),
        quality_profile_id: int(v, "qualityProfileId"),
        minimum_availability: text(v, "minimumAvailability"),
        in_cinemas: text(v, "inCinemas"),
        digital_release: text(v, "digitalRelease"),
        physical_release: text(v, "physicalRelease"),
        movie_file,
        raw: v.clone(),
    })
}

fn statistics(v: &Value) -> Option<Statistics> {
    let s = v.get("statistics").filter(|s| s.is_object())?;
    Some(Statistics {
        episode_file_count: int(s, "episodeFileCount"),
        episode_count: int(s, "episodeCount"),
        total_episode_count: int(s, "totalEpisodeCount"),
        season_count: int(s, "seasonCount"),
        size_on_disk: size(s, "sizeOnDisk"),
    })
}

pub fn parse_series(v: &Value) -> Option<Series> {
    let title = text(v, "title")?;
    let mut seasons: Vec<Season> = v
        .get("seasons")
        .map(list)
        .unwrap_or_default()
        .iter()
        .filter(|s| s.is_object())
        .map(|s| Season {
            season_number: int(s, "seasonNumber").unwrap_or(0),
            monitored: flag(s, "monitored") == Some(true),
            statistics: statistics(s),
        })
        .collect();
    seasons.sort_by_key(|s| s.season_number);
    Some(Series {
        id: positive(int(v, "id")),
        title,
        year: positive(int(v, "year")),
        tvdb_id: positive(int(v, "tvdbId")),
        tmdb_id: positive(int(v, "tmdbId")),
        imdb_id: text(v, "imdbId"),
        overview: text(v, "overview"),
        images: images(v),
        monitored: flag(v, "monitored"),
        status: text(v, "status"),
        network: text(v, "network"),
        series_type: text(v, "seriesType"),
        season_folder: flag(v, "seasonFolder"),
        seasons,
        statistics: statistics(v),
        quality_profile_id: int(v, "qualityProfileId"),
        raw: v.clone(),
    })
}

pub fn parse_episode(v: &Value) -> Option<Episode> {
    Some(Episode {
        id: positive(int(v, "id"))?,
        series_id: int(v, "seriesId"),
        season_number: int(v, "seasonNumber"),
        episode_number: int(v, "episodeNumber"),
        title: text(v, "title"),
        air_date_utc: text(v, "airDateUtc").or_else(|| text(v, "airDate")),
        monitored: flag(v, "monitored"),
        has_file: flag(v, "hasFile"),
        series: v.get("series").and_then(parse_series),
    })
}

fn queue_state(v: &Value) -> QueueState {
    let get = |k| text(v, k).unwrap_or_default().to_ascii_lowercase();
    let status = get("status");
    let tracked = get("trackedDownloadStatus");
    let state = get("trackedDownloadState");
    match () {
        _ if status == "failed"
            || tracked == "error"
            || state == "failedpending"
            || state == "failed" =>
        {
            QueueState::Failed
        }
        _ if tracked == "warning" || status == "warning" => QueueState::Warning,
        _ if matches!(
            state.as_str(),
            "importpending" | "importing" | "importblocked"
        ) =>
        {
            QueueState::Importing
        }
        _ if status == "completed" || state == "imported" => QueueState::Completed,
        _ => match status.as_str() {
            "paused" => QueueState::Paused,
            "queued" | "delay" | "downloadclientunavailable" | "" => QueueState::Queued,
            "downloading" => QueueState::Downloading,
            _ => QueueState::Unknown,
        },
    }
}

/// `series` resolves Sonarr records that only carry `seriesId`.
pub fn parse_queue_item(
    service: Service,
    v: &Value,
    series: Option<&HashMap<i64, Series>>,
) -> Option<QueueItem> {
    let id = int(v, "id")?;
    let sonarr = service == Service::Sonarr;
    let movie = if sonarr {
        None
    } else {
        v.get("movie").and_then(parse_movie)
    };
    let series_id = if sonarr { int(v, "seriesId") } else { None };
    let show = if sonarr {
        v.get("series")
            .and_then(parse_series)
            .or_else(|| series?.get(&series_id?).cloned())
    } else {
        None
    };
    let ep = v.get("episode").filter(|e| e.is_object());
    let total = size(v, "size");
    let left = size(v, "sizeleft").or_else(|| size(v, "sizeLeft"));
    let progress = match (total, left) {
        (Some(t), Some(l)) if t > 0 => Some((1.0 - l as f64 / t as f64).clamp(0.0, 1.0)),
        _ => None,
    };
    let messages = v
        .get("statusMessages")
        .map(list)
        .unwrap_or_default()
        .iter()
        .flat_map(|m| {
            let msgs: Vec<String> = m
                .get("messages")
                .map(list)
                .unwrap_or_default()
                .iter()
                .filter_map(|s| s.as_str().filter(|s| !s.is_empty()).map(str::to_string))
                .collect();
            if msgs.is_empty() {
                text(m, "title").into_iter().collect()
            } else {
                msgs
            }
        })
        .collect();
    let release_title = text(v, "title").unwrap_or_else(|| "Unknown release".into());
    let season = match ep {
        Some(e) => int(e, "seasonNumber"),
        None => int(v, "seasonNumber").or_else(|| season_from_release(&release_title)),
    };
    let episode_label = if sonarr {
        multi_episode_label(&release_title)
            .or_else(|| match ep {
                Some(e) => {
                    let parts = [
                        Some(episode_code(season, int(e, "episodeNumber"))),
                        text(e, "title"),
                    ];
                    Some(
                        parts
                            .into_iter()
                            .flatten()
                            .filter(|p| !p.is_empty())
                            .collect::<Vec<_>>()
                            .join(" · "),
                    )
                }
                None => season.map(|s| format!("Season {s}")),
            })
            .filter(|l| !l.is_empty())
    } else {
        None
    };
    let title = movie
        .as_ref()
        .map(|m| m.title.clone())
        .or_else(|| show.as_ref().map(|s| s.title.clone()))
        .or_else(|| {
            if sonarr {
                series_from_release(&release_title)
            } else {
                None
            }
        })
        .unwrap_or_else(|| release_title.clone());
    let images = movie
        .map(|m| m.images)
        .or(show.map(|s| s.images))
        .unwrap_or_default();
    Some(QueueItem {
        service,
        id,
        title,
        episode_label,
        series_id,
        download_id: text(v, "downloadId"),
        state: queue_state(v),
        size: total,
        size_left: left,
        progress,
        time_left: text(v, "timeleft").or_else(|| text(v, "timeLeft")),
        estimated_completion_time: text(v, "estimatedCompletionTime"),
        protocol: text(v, "protocol"),
        download_client: text(v, "downloadClient"),
        indexer: text(v, "indexer"),
        quality: quality_name(v),
        messages,
        error_message: text(v, "errorMessage"),
        images,
        release_title,
    })
}

/// 2160 / 1080 / 720 / 480 from the server's resolution or, failing that, the release title.
pub fn resolution_bucket(resolution: Option<i64>, title: &str) -> Option<u32> {
    let r = resolution.filter(|r| *r > 0).or_else(|| {
        let lower = title.to_ascii_lowercase();
        let words: Vec<&str> = lower.split(|c: char| !c.is_ascii_alphanumeric()).collect();
        let marked = words.iter().find_map(|w| {
            let digits = w.strip_suffix('p').or_else(|| w.strip_suffix('i'))?;
            let n: i64 = digits.parse().ok()?;
            [2160, 1440, 1080, 720, 576, 540, 480, 360]
                .contains(&n)
                .then_some(n)
        });
        marked.or_else(|| {
            words
                .iter()
                .any(|w| *w == "4k" || *w == "uhd")
                .then_some(2160)
        })
    })?;
    Some(match r {
        2000.. => 2160,
        1000.. => 1080,
        700.. => 720,
        _ => 480,
    })
}

fn age_minutes(v: &Value) -> Option<f64> {
    let m = float(v, "ageMinutes");
    let h = float(v, "ageHours");
    let d = float(v, "age");
    let positive = |x: Option<f64>, k: f64| x.filter(|x| *x > 0.0).map(|x| x * k);
    positive(m, 1.0)
        .or_else(|| positive(h, 60.0))
        .or_else(|| positive(d, 1440.0))
        .or(m)
        .or(h)
        .or(d)
}

pub fn parse_release(v: &Value, index: usize) -> Option<Release> {
    let guid = text(v, "guid")?;
    let title = text(v, "title")
        .or_else(|| text(v, "releaseTitle"))
        .unwrap_or_else(|| "Unknown release".into());
    let named = |key: &str| -> Vec<String> {
        v.get(key)
            .map(list)
            .unwrap_or_default()
            .iter()
            .filter_map(|x| x.as_str().map(str::to_string).or_else(|| text(x, "name")))
            .collect()
    };
    let rejections: Vec<String> = v
        .get("rejections")
        .map(list)
        .unwrap_or_default()
        .iter()
        .filter_map(|r| {
            r.as_str()
                .map(str::to_string)
                .or_else(|| text(r, "reason"))
                .or_else(|| text(r, "message"))
        })
        .collect();
    let protocol = match text(v, "protocol")
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "torrent" => Protocol::Torrent,
        "usenet" => Protocol::Usenet,
        _ => Protocol::Unknown,
    };
    let server_resolution = v
        .get("quality")
        .and_then(|q| q.get("quality"))
        .and_then(|q| int(q, "resolution"));
    Some(Release {
        guid,
        indexer_id: int(v, "indexerId").unwrap_or(0),
        indexer: text(v, "indexer"),
        protocol,
        size: size(v, "size"),
        age_minutes: age_minutes(v),
        seeders: int(v, "seeders"),
        leechers: int(v, "leechers"),
        quality: quality_name(v),
        resolution: resolution_bucket(server_resolution, &title),
        quality_weight: int(v, "qualityWeight"),
        release_weight: int(v, "releaseWeight"),
        languages: named("languages"),
        custom_formats: named("customFormats"),
        custom_format_score: int(v, "customFormatScore"),
        rejected: flag(v, "rejected") == Some(true) || !rejections.is_empty(),
        rejections,
        download_allowed: flag(v, "downloadAllowed"),
        full_season: flag(v, "fullSeason"),
        season_number: int(v, "seasonNumber"),
        index,
        title,
    })
}
