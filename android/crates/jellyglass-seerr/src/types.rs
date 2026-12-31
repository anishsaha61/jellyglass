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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Details {
    pub title: Title,
    pub genres: Vec<String>,
    /// Films only.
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
    Some(Details {
        title,
        genres: list(&v["genres"])
            .iter()
            .filter_map(|g| text(g, "name").map(str::to_owned))
            .collect(),
        minutes: v["runtime"]
            .as_i64()
            .filter(|m| *m > 0 && kind == Kind::Movie),
        seasons,
        pick_seasons: settings["partialRequestsEnabled"].as_bool() != Some(false),
    })
}
