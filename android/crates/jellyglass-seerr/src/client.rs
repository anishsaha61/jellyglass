use std::fmt;
use std::time::Duration;

use serde_json::{json, Value};
use ureq::http::{HeaderValue, Method, Request};
use url::Url;

use crate::types::*;

const USER_AGENT: &str = concat!("Jellyglass/", env!("CARGO_PKG_VERSION"));
const MAX_JSON_BYTES: u64 = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

/// Which of TMDB's pictures, and so how large.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Picture {
    Poster,
    Backdrop,
    /// Of a person.
    Face,
}

impl Picture {
    fn size(self) -> &'static str {
        match self {
            Picture::Poster => "w342",
            Picture::Backdrop => "w1280",
            Picture::Face => "w185",
        }
    }
}

pub const TIMEOUT: Duration = Duration::from_secs(10);
/// Where posters come from if Seerr does not cache them itself.
pub const TMDB_IMAGES: &str = "https://image.tmdb.org";

/// `host:5055/` -> `http://host:5055`; drops user info, query, hash, trailing slashes and a pasted
/// `/api/v1`. `None` when the input is not an http(s) URL.
pub fn normalize_url(input: &str) -> Option<String> {
    let s = input.trim();
    if s.is_empty() || s.chars().any(char::is_whitespace) {
        return None;
    }
    let with_scheme = if s.contains("://") {
        s.to_string()
    } else {
        format!("http://{s}")
    };
    let u = Url::parse(&with_scheme).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let host = u.host_str()?;
    let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
    let path = u.path().trim_end_matches('/');
    let path = path.strip_suffix("/api/v1").unwrap_or(path);
    Some(format!("{}://{host}{port}{path}", u.scheme()))
}

/// Connection settings. `Debug` never prints the key.
#[derive(Clone, PartialEq, Eq)]
pub struct Config {
    url: String,
    api_key: String,
}

impl Config {
    pub fn new(url: &str, api_key: &str) -> Result<Self, Error> {
        let bad = |message: &str| Error {
            kind: ErrorKind::Config,
            message: message.to_owned(),
        };
        let url = normalize_url(url)
            .ok_or_else(|| bad("The address is missing or is not an http(s) URL."))?;
        let key = api_key.trim();
        if key.is_empty() || HeaderValue::from_str(key).is_err() {
            return Err(bad("The API key is missing or malformed."));
        }
        Ok(Config {
            url,
            api_key: key.to_owned(),
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    /// `false` for plain http: the key travels in clear text.
    pub fn is_encrypted(&self) -> bool {
        self.url.starts_with("https://")
    }

    /// For persisting the setting. Never log or display it.
    pub fn api_key(&self) -> &str {
        &self.api_key
    }
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("url", &self.url)
            .field("api_key", &"***")
            .finish()
    }
}

/// Blocking client. Cheap to clone and `Send + Sync`.
#[derive(Clone)]
pub struct Client {
    config: Config,
    http: ureq::Agent,
    images: String,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.config.fmt(f)
    }
}

impl Client {
    /// Uses the app's shared TLS setup, so user-installed CAs are trusted on Android.
    pub fn new(config: Config) -> Self {
        let agent = jellyglass_core::http::agent(USER_AGENT, Some(TIMEOUT));
        Self::with_agent(config, agent, TMDB_IMAGES)
    }

    /// `images`: where TMDB's posters are.
    pub fn with_agent(config: Config, http: ureq::Agent, images: &str) -> Self {
        Client {
            config,
            http,
            images: images.to_owned(),
        }
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    fn error(&self, kind: ErrorKind, message: impl AsRef<str>) -> Error {
        let message = message.as_ref().replace(&self.config.api_key, "***");
        Error { kind, message }
    }

    fn transport(&self, e: ureq::Error) -> Error {
        let text = e.to_string();
        let lower = text.to_ascii_lowercase();
        let kind = if matches!(&e, ureq::Error::Timeout(_)) {
            ErrorKind::Timeout
        } else if ["certificate", "tls", "handshake"]
            .iter()
            .any(|w| lower.contains(w))
        {
            ErrorKind::Tls
        } else {
            ErrorKind::Network
        };
        self.error(kind, format!("{}: {text}", self.config.url))
    }

    /// One request, without following redirects. Returns the status and the body.
    fn send(
        &self,
        method: Method,
        url: &str,
        with_key: bool,
        body: Option<&Value>,
        limit: u64,
    ) -> Result<(u16, Vec<u8>), Error> {
        let mut req = Request::builder().method(method).uri(url);
        if with_key {
            // Validated in `Config::new`.
            let mut key = HeaderValue::from_str(&self.config.api_key)
                .unwrap_or_else(|_| HeaderValue::from_static(""));
            key.set_sensitive(true);
            req = req.header("X-Api-Key", key);
        }
        if body.is_some() {
            req = req.header("Content-Type", "application/json");
        }
        let invalid = |_| self.error(ErrorKind::Config, "Invalid address.");
        macro_rules! run {
            ($request:expr) => {
                self.http.run(
                    self.http
                        .configure_request($request)
                        .max_redirects(0)
                        .max_redirects_will_error(false)
                        .http_status_as_error(false)
                        .timeout_global(Some(TIMEOUT))
                        .build(),
                )
            };
        }
        let result = match body {
            Some(b) => run!(req.body(b.to_string()).map_err(invalid)?),
            None => run!(req.body(()).map_err(invalid)?),
        };
        let mut res = result.map_err(|e| self.transport(e))?;
        let status = res.status().as_u16();
        let bytes = res
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()
            .map_err(|e| self.transport(e))?;
        Ok((status, bytes))
    }

    /// `path` starts with `/` and is relative to `/api/v1`. Returns the status with the JSON.
    fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(u16, Value), Error> {
        let url = format!("{}/api/v1{path}", self.config.url);
        let (status, bytes) = self.send(method, &url, true, body, MAX_JSON_BYTES)?;
        let parsed: Option<Value> = serde_json::from_slice(&bytes).ok();
        if (200..300).contains(&status) {
            return match parsed {
                Some(v) => Ok((status, v)),
                None => Err(self.error(ErrorKind::NotSeerr, "It did not answer with JSON.")),
            };
        }
        let said = parsed
            .as_ref()
            .and_then(|v| v["message"].as_str().or(v["error"].as_str()));
        let csrf = said.is_some_and(|m| m.to_ascii_lowercase().contains("csrf"));
        let said: Option<String> = said.map(|m| m.chars().take(200).collect());
        Err(match status {
            403 if csrf => self.error(ErrorKind::Csrf, "CSRF protection is on."),
            // Seerr also answers 403 for a quota or a missing permission, and says which.
            401 | 403 if said.as_deref().is_none_or(|m| m.contains("permission to access")) => {
                self.error(ErrorKind::Auth, "API key rejected.")
            }
            300..=399 => self.error(
                ErrorKind::NotSeerr,
                "The server redirected. Use the final address (https, path).",
            ),
            404 if said.is_none() => self.error(ErrorKind::NotSeerr, format!("Not found: {url}")),
            _ => self.error(
                ErrorKind::Refused,
                said.unwrap_or_else(|| format!("HTTP {status}")),
            ),
        })
    }

    fn get(&self, path: &str) -> Result<Value, Error> {
        self.call(Method::GET, path, None).map(|r| r.1)
    }

    /// Checks the address and the key.
    pub fn test(&self) -> Result<Connected, Error> {
        let status = self.get("/status")?;
        let version = status["version"]
            .as_str()
            .ok_or_else(|| self.error(ErrorKind::NotSeerr, "It reports no version."))?;
        // `/status` answers anybody; this one needs the key.
        let me = self.get("/auth/me")?;
        let user = ["displayName", "username", "jellyfinUsername", "email"]
            .iter()
            .find_map(|k| me[k].as_str().filter(|s| !s.is_empty()))
            .unwrap_or("administrator");
        Ok(Connected {
            version: version.to_owned(),
            user: user.to_owned(),
        })
    }

    fn page(&self, path: &str, kind: Option<Kind>) -> Result<Vec<Title>, Error> {
        let page = self.get(path)?;
        let results = page["results"]
            .as_array()
            .ok_or_else(|| self.error(ErrorKind::NotSeerr, "It sent no list."))?;
        Ok(results
            .iter()
            .filter_map(|v| crate::types::title(v, kind))
            .collect())
    }

    /// Films and series together; "popular" and "upcoming" take turns between the two.
    pub fn row(&self, row: Row) -> Result<Vec<Title>, Error> {
        let (films, series) = match row {
            Row::Trending => return self.page("/discover/trending?page=1", None),
            Row::Popular => ("/discover/movies?page=1", "/discover/tv?page=1"),
            Row::Upcoming => (
                "/discover/movies/upcoming?page=1",
                "/discover/tv/upcoming?page=1",
            ),
        };
        let mut films = self.page(films, Some(Kind::Movie))?.into_iter();
        let mut series = self.page(series, Some(Kind::Tv))?.into_iter();
        let mut out = Vec::new();
        loop {
            let (a, b) = (films.next(), series.next());
            if a.is_none() && b.is_none() {
                return Ok(out);
            }
            out.extend(a);
            out.extend(b);
        }
    }

    pub fn details(&self, kind: Kind, id: i64) -> Result<Details, Error> {
        let v = self.get(&format!("/{}/{id}", kind.name()))?;
        // A series' seasons depend on them; for a film only the certification's region does.
        let settings = match (kind, self.get("/settings/public")) {
            (Kind::Movie, s) => s.unwrap_or_default(),
            (Kind::Tv, s) => s?,
        };
        crate::types::details(&v, kind, &settings)
            .ok_or_else(|| self.error(ErrorKind::NotSeerr, "It sent no title."))
    }

    /// Rotten Tomatoes, and for films IMDb. Seerr answers 404 when it finds none.
    pub fn ratings(&self, kind: Kind, id: i64) -> Result<Ratings, Error> {
        let base = format!("/{}/{id}", kind.name());
        let found = match kind {
            // Older servers have no combined one.
            Kind::Movie => self
                .get(&format!("{base}/ratingscombined"))
                .or_else(|_| self.get(&format!("{base}/ratings")))?,
            Kind::Tv => self.get(&format!("{base}/ratings"))?,
        };
        crate::types::ratings(&found).ok_or_else(|| self.error(ErrorKind::Refused, "No ratings."))
    }

    pub fn recommendations(&self, kind: Kind, id: i64) -> Result<Vec<Title>, Error> {
        let path = format!("/{}/{id}/recommendations?page=1", kind.name());
        self.page(&path, Some(kind))
    }

    pub fn similar(&self, kind: Kind, id: i64) -> Result<Vec<Title>, Error> {
        let path = format!("/{}/{id}/similar?page=1", kind.name());
        self.page(&path, Some(kind))
    }

    /// The films of a collection, oldest first.
    pub fn collection(&self, id: i64) -> Result<Collection, Error> {
        let v = self.get(&format!("/collection/{id}"))?;
        crate::types::collection(&v)
            .ok_or_else(|| self.error(ErrorKind::NotSeerr, "It sent no collection."))
    }

    pub fn request(&self, kind: Kind, id: i64, seasons: &Seasons) -> Result<Requested, Error> {
        let mut body = json!({ "mediaType": kind.name(), "mediaId": id, "is4k": false });
        if kind == Kind::Tv {
            body["seasons"] = match seasons {
                Seasons::All => "all".into(),
                Seasons::Only(n) => n.clone().into(),
            };
        }
        let (status, v) = self.call(Method::POST, "/request", Some(&body))?;
        // 202: every season asked for is there or requested already; nothing was made.
        if status == 202 {
            let said = v["message"].as_str().unwrap_or("Nothing left to request.");
            return Err(self.error(ErrorKind::Refused, said));
        }
        Ok(match v["status"].as_i64() {
            Some(1) => Requested::Waiting,
            _ => Requested::Approved,
        })
    }

    /// Where a picture is looked for, best first.
    fn picture_urls(&self, path: &str, which: Picture) -> [String; 2] {
        let size = which.size();
        [
            format!("{}/imageproxy/tmdb/t/p/{size}{path}", self.config.url),
            format!("{}/t/p/{size}{path}", self.images),
        ]
    }

    /// From Seerr if it caches pictures (else it answers 404), else from TMDB, as its web page
    /// does. Neither is sent the key. `path` is a [`Title::poster`], [`About::backdrop`] or
    /// [`Person::photo`].
    pub fn picture(&self, path: &str, which: Picture) -> Result<Vec<u8>, Error> {
        if crate::types::poster_path(&path.into()).is_none() {
            return Err(self.error(ErrorKind::Config, "Not a picture path."));
        }
        let mut last = self.error(ErrorKind::Refused, "No picture.");
        for url in self.picture_urls(path, which) {
            match self.send(Method::GET, &url, false, None, MAX_IMAGE_BYTES) {
                Ok((200, bytes)) => return Ok(bytes),
                Ok((status, _)) => {
                    last = self.error(ErrorKind::Refused, format!("Picture: HTTP {status}."))
                }
                Err(e) => last = e,
            }
        }
        Err(last)
    }
}
