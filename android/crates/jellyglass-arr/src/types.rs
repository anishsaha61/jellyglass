//! Normalised shapes of the v3 resources. Anything a server may omit is an `Option`; `raw` keeps the
//! original JSON so PUT / POST send the resource back unchanged except for the edited fields.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Service {
    Radarr,
    Sonarr,
}

impl Service {
    pub fn label(self) -> &'static str {
        match self {
            Service::Radarr => "Radarr",
            Service::Sonarr => "Sonarr",
        }
    }

    pub fn default_port(self) -> u16 {
        match self {
            Service::Radarr => 7878,
            Service::Sonarr => 8989,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
    pub cover_type: String,
    /// Server-local `/MediaCover/...` path.
    pub url: Option<String>,
    /// TMDB / TheTVDB CDN.
    pub remote_url: Option<String>,
}

/// Where to load an image from. When `authenticated`, use [`crate::ArrClient::fetch_image`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageSource {
    pub url: String,
    pub authenticated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemStatus {
    pub app_name: String,
    pub version: String,
    pub instance_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionTest {
    pub status: SystemStatus,
    /// e.g. Sonarr's address entered in the Radarr row.
    pub wrong_app: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualityProfile {
    pub id: i64,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RootFolder {
    pub id: i64,
    pub path: String,
    pub free_space: Option<u64>,
    pub accessible: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MovieFile {
    pub quality: Option<String>,
    pub size: Option<u64>,
    pub relative_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Movie {
    /// `Some` when the movie is already in Radarr.
    pub id: Option<i64>,
    pub title: String,
    pub year: Option<i64>,
    pub tmdb_id: Option<i64>,
    pub imdb_id: Option<String>,
    pub overview: Option<String>,
    pub images: Vec<Image>,
    pub monitored: Option<bool>,
    pub has_file: Option<bool>,
    pub is_available: Option<bool>,
    pub status: Option<String>,
    pub size_on_disk: Option<u64>,
    pub quality_profile_id: Option<i64>,
    pub minimum_availability: Option<String>,
    pub in_cinemas: Option<String>,
    pub digital_release: Option<String>,
    pub physical_release: Option<String>,
    pub movie_file: Option<MovieFile>,
    pub raw: Value,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Statistics {
    pub episode_file_count: Option<i64>,
    /// Monitored, aired episodes.
    pub episode_count: Option<i64>,
    pub total_episode_count: Option<i64>,
    pub season_count: Option<i64>,
    pub size_on_disk: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Season {
    pub season_number: i64,
    pub monitored: bool,
    pub statistics: Option<Statistics>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Series {
    /// `Some` when the series is already in Sonarr.
    pub id: Option<i64>,
    pub title: String,
    pub year: Option<i64>,
    pub tvdb_id: Option<i64>,
    pub tmdb_id: Option<i64>,
    pub imdb_id: Option<String>,
    pub overview: Option<String>,
    pub images: Vec<Image>,
    pub monitored: Option<bool>,
    pub status: Option<String>,
    pub network: Option<String>,
    pub series_type: Option<String>,
    pub season_folder: Option<bool>,
    /// Sorted by number; 0 is Specials.
    pub seasons: Vec<Season>,
    pub statistics: Option<Statistics>,
    pub quality_profile_id: Option<i64>,
    pub raw: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Episode {
    pub id: i64,
    pub series_id: Option<i64>,
    pub season_number: Option<i64>,
    pub episode_number: Option<i64>,
    pub title: Option<String>,
    pub air_date_utc: Option<String>,
    pub monitored: Option<bool>,
    pub has_file: Option<bool>,
    pub series: Option<Series>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueState {
    Downloading,
    Queued,
    Paused,
    Warning,
    Failed,
    Completed,
    Importing,
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QueueItem {
    pub service: Service,
    pub id: i64,
    /// Raw release name.
    pub release_title: String,
    /// Primary line: the movie or SERIES name.
    pub title: String,
    /// Secondary line (Sonarr): "S01E03 · Episode title", "S01E01-E03" or "Season 1".
    pub episode_label: Option<String>,
    pub series_id: Option<i64>,
    /// Rows of one download (season pack) share this.
    pub download_id: Option<String>,
    pub state: QueueState,
    pub size: Option<u64>,
    pub size_left: Option<u64>,
    /// 0.0..=1.0
    pub progress: Option<f64>,
    /// "hh:mm:ss" or "d.hh:mm:ss"; see [`crate::format::time_left`].
    pub time_left: Option<String>,
    pub estimated_completion_time: Option<String>,
    pub protocol: Option<String>,
    pub download_client: Option<String>,
    pub indexer: Option<String>,
    pub quality: Option<String>,
    pub messages: Vec<String>,
    pub error_message: Option<String>,
    pub images: Vec<Image>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Queue {
    pub items: Vec<QueueItem>,
    /// Server's total; may exceed `items.len()` (first 100 are fetched).
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissingEpisode {
    pub id: i64,
    pub season_number: Option<i64>,
    pub episode_number: Option<i64>,
    pub title: Option<String>,
    pub air_date_utc: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MissingEntry {
    pub service: Service,
    /// Movie id (Radarr) or series id (Sonarr).
    pub id: i64,
    pub series_id: Option<i64>,
    pub title: String,
    /// "2009 · Released" or "5 missing · S01E03-E07".
    pub subtitle: String,
    /// Sonarr: this series' missing episodes, oldest first. Empty for Radarr.
    pub episodes: Vec<MissingEpisode>,
    /// Sonarr: newest missing air date.
    pub date: Option<String>,
    pub images: Vec<Image>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Missing {
    pub items: Vec<MissingEntry>,
    /// Sonarr: number of series grouped. Radarr: number of movies.
    pub total: usize,
    /// The page cap was hit: show `total` with a "+".
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CalendarEntry {
    pub service: Service,
    /// Stable list key.
    pub key: String,
    pub title: String,
    pub subtitle: String,
    /// ISO 8601 as sent by the server.
    pub date: String,
    /// Unix seconds of `date`, for sorting and local-day grouping.
    pub timestamp: i64,
    pub has_file: bool,
    pub images: Vec<Image>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandResult {
    pub id: Option<i64>,
    pub name: Option<String>,
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    MoviesSearch(Vec<i64>),
    SeriesSearch(i64),
    SeasonSearch {
        series_id: i64,
        season_number: i64,
    },
    EpisodeSearch(Vec<i64>),
    /// "Search all" on Radarr's missing list.
    MissingMoviesSearch,
    /// "Search all" on Sonarr's missing list.
    MissingEpisodeSearch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Monitor {
    #[default]
    All,
    Future,
    Missing,
    Existing,
    FirstSeason,
    LatestSeason,
    Pilot,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddMovieOptions {
    pub quality_profile_id: i64,
    pub root_folder_path: String,
    pub monitored: bool,
    /// "announced" | "inCinemas" | "released"
    pub minimum_availability: String,
    /// Ignored when not monitored.
    pub search: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddSeriesOptions {
    pub quality_profile_id: i64,
    pub root_folder_path: String,
    pub monitored: bool,
    pub monitor: Monitor,
    /// "standard" | "daily" | "anime"
    pub series_type: String,
    pub season_folder: bool,
    /// Ignored when not monitored or `monitor` is `None`.
    pub search: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Torrent,
    Usenet,
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Release {
    pub guid: String,
    pub indexer_id: i64,
    pub title: String,
    pub indexer: Option<String>,
    pub protocol: Protocol,
    pub size: Option<u64>,
    pub age_minutes: Option<f64>,
    pub seeders: Option<i64>,
    pub leechers: Option<i64>,
    pub quality: Option<String>,
    /// 2160 | 1080 | 720 | 480
    pub resolution: Option<u32>,
    pub quality_weight: Option<i64>,
    pub release_weight: Option<i64>,
    pub languages: Vec<String>,
    pub custom_formats: Vec<String>,
    pub custom_format_score: Option<i64>,
    pub rejected: bool,
    pub rejections: Vec<String>,
    /// `Some(false)`: the server could not map the release to the target.
    pub download_allowed: Option<bool>,
    pub full_season: Option<bool>,
    pub season_number: Option<i64>,
    /// Position in the reply (the server's "best first" order).
    pub index: usize,
}

/// What an interactive search is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReleaseTarget {
    Movie { movie_id: i64 },
    Episode { episode_id: i64 },
    Season { series_id: i64, season_number: i64 },
}

impl ReleaseTarget {
    pub fn service(self) -> Service {
        match self {
            ReleaseTarget::Movie { .. } => Service::Radarr,
            _ => Service::Sonarr,
        }
    }
}
