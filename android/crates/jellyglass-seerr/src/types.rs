use std::fmt;

use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Kind {
    Movie,
    Tv,
}

impl Kind {
    /// As Seerr writes it.
    pub fn name(self) -> &'static str {
        match self {
            Kind::Movie => "movie",
            Kind::Tv => "tv",
        }
    }
}

/// One of the rows on the home page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Row {
    Trending,
    Popular,
    Upcoming,
}

impl Row {
    pub const ALL: [Row; 3] = [Row::Trending, Row::Popular, Row::Upcoming];

    pub fn title(self) -> &'static str {
        match self {
            Row::Trending => "Trending",
            Row::Popular => "Popular",
            Row::Upcoming => "Upcoming",
        }
    }
}

/// How much of a title, or of a season, is on the media server or on its way there.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Availability {
    /// Nobody asked for it. Also for what was deleted again.
    #[default]
    Missing,
    /// Asked for, waiting for approval.
    Pending,
    /// Approved, being looked for or downloaded.
    Processing,
    Partial,
    Available,
}

impl Availability {
    /// `MediaStatus` of Seerr. 6 is "deleted" in older servers and "blocklisted" in newer ones,
    /// which then refuse the request themselves.
    pub(crate) fn of(status: Option<i64>) -> Self {
        match status {
            Some(2) => Self::Pending,
            Some(3) => Self::Processing,
            Some(4) => Self::Partial,
            Some(5) => Self::Available,
            _ => Self::Missing,
        }
    }

    /// `None`: nothing to say.
    pub fn label(self) -> Option<&'static str> {
        match self {
            Self::Missing => None,
            Self::Pending => Some("Requested"),
            Self::Processing => Some("Processing"),
            Self::Partial => Some("Partly available"),
            Self::Available => Some("Available"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Title {
    pub kind: Kind,
    /// Of TMDB, which is what Seerr uses.
    pub id: i64,
    pub name: String,
    pub year: Option<i64>,
    pub overview: String,
    /// TMDB's poster path, e.g. `/abc.jpg`.
    pub poster: Option<String>,
    pub availability: Availability,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Season {
    pub number: i64,
    pub episodes: i64,
    pub availability: Availability,
}

impl Season {
    pub fn requestable(&self) -> bool {
        self.availability == Availability::Missing
    }
}

/// A member of the cast.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Person {
    pub name: String,
    pub role: Option<String>,
    /// TMDB's picture path.
    pub photo: Option<String>,
}

/// What a title's own page adds to its name and overview. Anything Seerr leaves out is empty.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct About {
    /// TMDB's path of the wide artwork.
    pub backdrop: Option<String>,
    pub tagline: Option<String>,
    /// `YYYY-MM-DD`: the release of a film, the first episode of a series.
    pub released: Option<String>,
    /// Series only, as are the next two.
    pub last_aired: Option<String>,
    pub next_episode: Option<String>,
    pub creators: Vec<String>,
    /// "Released", "Returning Series", ...
    pub status: Option<String>,
    pub language: Option<String>,
    /// Content rating, e.g. "PG-13", of the region set in Seerr, else of the US.
    pub certification: Option<String>,
    /// TMDB's score in tenths: 78 is 7.8.
    pub score: Option<i64>,
    pub votes: i64,
    pub studios: Vec<String>,
    pub networks: Vec<String>,
    pub directors: Vec<String>,
    pub writers: Vec<String>,
    pub cast: Vec<Person>,
    /// A YouTube page.
    pub trailer: Option<String>,
    /// The film series it belongs to: its number and name.
    pub collection: Option<(i64, String)>,
    /// US dollars.
    pub budget: Option<i64>,
    pub revenue: Option<i64>,
    pub keywords: Vec<String>,
}

/// Scores of others, which Seerr looks up separately.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ratings {
    /// Rotten Tomatoes, percent.
    pub critics: Option<i64>,
    pub audience: Option<i64>,
    /// IMDb, in tenths. Films only.
    pub imdb: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Collection {
    pub name: String,
    pub parts: Vec<Title>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Details {
    pub title: Title,
    pub about: About,
    pub genres: Vec<String>,
    /// Of the film, or of an episode.
    pub minutes: Option<i64>,
    /// Series only: those that have episodes, without specials unless Seerr offers them.
    pub seasons: Vec<Season>,
    /// Seerr lets single seasons be requested.
    pub pick_seasons: bool,
}

impl Details {
    pub fn requestable(&self) -> bool {
        match self.title.kind {
            Kind::Movie => self.title.availability == Availability::Missing,
            Kind::Tv => self.seasons.iter().any(Season::requestable),
        }
    }
}

/// What of a series to ask for. Films ignore it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Seasons {
    All,
    Only(Vec<i64>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connected {
    pub version: String,
    /// Whose name the requests carry.
    pub user: String,
}

/// What became of a request that Seerr accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Requested {
    Waiting,
    Approved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    Config,
    Network,
    Tls,
    Timeout,
    /// The API key was not accepted.
    Auth,
    /// The address is not a Seerr.
    NotSeerr,
    /// Seerr's CSRF protection refuses everything that changes something.
    Csrf,
    /// It answered, and said no.
    Refused,
}

/// The message never contains the API key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    pub kind: ErrorKind,
    pub message: String,
}

impl Error {
    /// A title and what to do about it.
    pub fn explain(&self) -> (String, String) {
        let (title, detail) = match self.kind {
            ErrorKind::Config => ("Seerr is not set up", self.message.as_str()),
            ErrorKind::Network => ("Can't reach Seerr", self.message.as_str()),
            ErrorKind::Tls => ("Secure connection to Seerr failed", "If it uses your own certificate authority, install that CA certificate on this phone."),
            ErrorKind::Timeout => ("Seerr did not answer in time", self.message.as_str()),
            ErrorKind::Auth => ("Seerr rejected the API key", "Copy it from Seerr: Settings, General, API Key."),
            ErrorKind::NotSeerr => ("That address doesn't look like Seerr", self.message.as_str()),
            ErrorKind::Csrf => ("Seerr refused: CSRF protection is on", "Switch off \"Enable CSRF Protection\" in Seerr under Settings, Network, then restart Seerr."),
            ErrorKind::Refused => return (format!("Seerr: {}", self.message), String::new()),
        };
        (title.to_owned(), detail.to_owned())
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Seerr: {}", self.message)
    }
}

impl std::error::Error for Error {}

// ---- reading ---------------------------------------------------------------------------------------

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v[key].as_str().filter(|s| !s.is_empty())
}

/// Only a plain file name, so that it can't lead a picture request anywhere else.
pub(crate) fn poster_path(v: &Value) -> Option<String> {
    let path = v.as_str()?;
    let name = path.strip_prefix('/')?;
    let plain = !name.is_empty()
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    plain.then(|| path.to_owned())
}

/// `None`: a person, a collection, or something without a number or a name.
pub(crate) fn title(v: &Value, kind: Option<Kind>) -> Option<Title> {
    let kind = kind.or(match v["mediaType"].as_str() {
        Some("movie") => Some(Kind::Movie),
        Some("tv") => Some(Kind::Tv),
        _ => None,
    })?;
    let (name, date) = match kind {
        Kind::Movie => ("title", "releaseDate"),
        Kind::Tv => ("name", "firstAirDate"),
    };
    Some(Title {
        kind,
        id: v["id"].as_i64()?,
        name: text(v, name)?.to_owned(),
        year: text(v, date).and_then(|d| d.get(..4)?.parse().ok()),
        overview: text(v, "overview").unwrap_or_default().to_owned(),
        poster: poster_path(&v["posterPath"]),
        availability: Availability::of(v["mediaInfo"]["status"].as_i64()),
    })
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

/// Requests that still stand: not the 4K ones, not declined (3), not completed (5).
fn open_requests(media: &Value) -> impl Iterator<Item = &Value> {
    list(&media["requests"]).iter().filter(|r| {
        r["is4k"].as_bool() != Some(true) && !matches!(r["status"].as_i64(), Some(3 | 5))
    })
}

fn waiting(request: &Value) -> Availability {
    match request["status"].as_i64() {
        Some(1) => Availability::Pending,
        _ => Availability::Processing,
    }
}

const MOST_CAST: usize = 20;
const MOST_NAMES: usize = 4;
const MOST_KEYWORDS: usize = 12;

/// Without repeats, in the order given.
fn names<'a>(all: impl Iterator<Item = &'a Value>, most: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in all.filter_map(|v| text(v, "name")) {
        if out.len() < most && !out.iter().any(|n| n == name) {
            out.push(name.to_owned());
        }
    }
    out
}

fn date(v: &Value) -> Option<String> {
    v.as_str()
        .and_then(|d| d.get(..10))
        .filter(|d| d.split('-').count() == 3)
        .map(str::to_owned)
}

/// A score out of ten, in tenths. Zero means that nobody voted.
fn tenths(v: &Value) -> Option<i64> {
    v.as_f64()
        .filter(|s| *s > 0.0 && *s <= 10.0)
        .map(|s| (s * 10.0).round() as i64)
}

fn percent(v: &Value) -> Option<i64> {
    v.as_f64()
        .filter(|p| (0.0..=100.0).contains(p))
        .map(|p| p.round() as i64)
}

/// The certification in the first of `regions` that has one.
fn certification(v: &Value, kind: Kind, regions: &[&str]) -> Option<String> {
    let all = match kind {
        Kind::Movie => list(&v["releases"]["results"]),
        Kind::Tv => list(&v["contentRatings"]["results"]),
    };
    regions.iter().find_map(|region| {
        let of = all
            .iter()
            .find(|r| r["iso_3166_1"].as_str() == Some(region))?;
        match kind {
            Kind::Movie => list(&of["release_dates"])
                .iter()
                .find_map(|d| text(d, "certification")),
            Kind::Tv => text(of, "rating"),
        }
        .map(str::to_owned)
    })
}

/// Only YouTube, and the address is put together here, so that the server can't open anything else.
fn trailer(v: &Value) -> Option<String> {
    let videos = list(&v["relatedVideos"]);
    ["Trailer", "Teaser"].iter().find_map(|kind| {
        videos
            .iter()
            .filter(|x| x["type"].as_str() == Some(kind) && x["site"].as_str() == Some("YouTube"))
            .filter_map(|x| {
                let key = text(x, "key")?;
                let plain = key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b));
                plain.then(|| (x["size"].as_i64().unwrap_or(0), key))
            })
            // The sharpest; of those the first.
            .rev()
            .max_by_key(|x| x.0)
            .map(|(_, key)| format!("https://www.youtube.com/watch?v={key}"))
    })
}

fn about(v: &Value, kind: Kind, settings: &Value) -> About {
    let regions: Vec<&str> = ["discoverRegion", "streamingRegion"]
        .iter()
        .filter_map(|k| text(settings, k))
        .chain(["US"])
        .collect();
    let crew = list(&v["credits"]["crew"]);
    let with_job = |jobs: &'static [&str]| {
        let of_job = crew
            .iter()
            .filter(move |c| c["job"].as_str().is_some_and(|j| jobs.contains(&j)));
        names(of_job, MOST_NAMES)
    };
    let code = text(v, "originalLanguage");
    let language = code.map(|code| {
        list(&v["spokenLanguages"])
            .iter()
            .find(|l| l["iso_639_1"].as_str() == Some(code))
            .and_then(|l| {
                ["englishName", "english_name", "name"]
                    .iter()
                    .find_map(|k| text(l, k))
            })
            .map_or_else(|| code.to_uppercase(), str::to_owned)
    });
    let money = |key: &str| v[key].as_i64().filter(|n| *n > 0);
    let films = kind == Kind::Movie;
    About {
        backdrop: poster_path(&v["backdropPath"]),
        tagline: text(v, "tagline").map(str::to_owned),
        released: date(&v[if films {
            "releaseDate"
        } else {
            "firstAirDate"
        }]),
        last_aired: date(&v["lastAirDate"]),
        next_episode: date(&v["nextEpisodeToAir"]["airDate"]),
        creators: names(list(&v["createdBy"]).iter(), MOST_NAMES),
        status: text(v, "status").map(str::to_owned),
        language,
        certification: certification(v, kind, &regions),
        score: tenths(&v["voteAverage"]),
        votes: v["voteCount"].as_i64().unwrap_or(0),
        studios: names(list(&v["productionCompanies"]).iter(), MOST_NAMES),
        networks: names(list(&v["networks"]).iter(), MOST_NAMES),
        directors: with_job(&["Director"]),
        writers: with_job(&["Screenplay", "Writer", "Story"]),
        cast: list(&v["credits"]["cast"])
            .iter()
            .filter_map(|p| {
                Some(Person {
                    name: text(p, "name")?.to_owned(),
                    role: text(p, "character").map(str::to_owned),
                    photo: poster_path(&p["profilePath"]),
                })
            })
            .take(MOST_CAST)
            .collect(),
        trailer: trailer(v),
        collection: v["collection"]["id"]
            .as_i64()
            .zip(text(&v["collection"], "name"))
            .map(|(id, name)| (id, name.to_owned())),
        budget: money("budget"),
        revenue: money("revenue"),
        keywords: names(list(&v["keywords"]).iter(), MOST_KEYWORDS),
    }
}

/// `/ratingscombined` of a film, or `/ratings`, which has Rotten Tomatoes alone. `None`: nothing.
pub(crate) fn ratings(v: &Value) -> Option<Ratings> {
    let rt = if v["rt"].is_object() { &v["rt"] } else { v };
    let found = Ratings {
        critics: percent(&rt["criticsScore"]),
        audience: percent(&rt["audienceScore"]),
        imdb: tenths(&v["imdb"]["criticsScore"]),
    };
    (found != Ratings::default()).then_some(found)
}

pub(crate) fn collection(v: &Value) -> Option<Collection> {
    Some(Collection {
        name: text(v, "name")?.to_owned(),
        parts: list(&v["parts"])
            .iter()
            .filter_map(|p| title(p, Some(Kind::Movie)))
            .collect(),
    })
}

/// The same rules as Seerr's own request dialog.
pub(crate) fn details(v: &Value, kind: Kind, settings: &Value) -> Option<Details> {
    let mut title = title(v, Some(kind))?;
    let media = &v["mediaInfo"];
    let specials = settings["enableSpecialEpisodes"].as_bool() == Some(true);
    let seasons = list(&v["seasons"])
        .iter()
        .filter_map(|s| {
            let number = s["seasonNumber"].as_i64()?;
            let episodes = s["episodeCount"].as_i64().unwrap_or(0);
            if episodes == 0 || (number == 0 && !specials) {
                return None;
            }
            let same = |x: &&Value| x["seasonNumber"].as_i64() == Some(number);
            let mut availability = Availability::of(
                list(&media["seasons"])
                    .iter()
                    .find(same)
                    .and_then(|x| x["status"].as_i64()),
            );
            if availability == Availability::Missing {
                let asked = open_requests(media).find(|r| {
                    list(&r["seasons"])
                        .iter()
                        .any(|x| same(&x) && x["status"].as_i64() != Some(5))
                });
                availability = asked.map_or(Availability::Missing, waiting);
            }
            Some(Season {
                number,
                episodes,
                availability,
            })
        })
        .collect();
    if kind == Kind::Movie && title.availability == Availability::Missing {
        if let Some(r) = open_requests(media).next() {
            title.availability = waiting(r);
        }
    }
    let minutes = match kind {
        Kind::Movie => v["runtime"].as_i64(),
        Kind::Tv => v["episodeRunTime"][0].as_i64(),
    };
    Some(Details {
        title,
        about: about(v, kind, settings),
        genres: list(&v["genres"])
            .iter()
            .filter_map(|g| text(g, "name").map(str::to_owned))
            .collect(),
        minutes: minutes.filter(|m| *m > 0),
        seasons,
        pick_seasons: settings["partialRequestsEnabled"].as_bool() != Some(false),
    })
}
