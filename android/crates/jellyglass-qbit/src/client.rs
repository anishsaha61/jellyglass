use crate::{
    error::{Error, ErrorKind},
    types::*,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fmt,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use ureq::http::{HeaderMap, HeaderValue, Method, Request};
use url::{form_urlencoded, Url};

type Result<T> = std::result::Result<T, Error>;

const USER_AGENT: &str = concat!("Jellyglass/", env!("CARGO_PKG_VERSION"));
const TIMEOUT: Duration = Duration::from_secs(10);
/// Thousands of torrents come to a few megabytes.
const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// `192.168.1.5:8080/` -> `http://192.168.1.5:8080`. Adds `http://` when missing; drops user info,
/// query, hash, trailing slashes and a pasted `/api/v2/...`. Keeps the base path of a proxy.
pub fn normalize_url(input: &str) -> Option<String> {
    let s = input.trim();
    let with_scheme = if s.contains("://") {
        s.to_owned()
    } else {
        format!("http://{s}")
    };
    let u = Url::parse(&with_scheme).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
    let mut path: Vec<&str> = u.path().split('/').filter(|p| !p.is_empty()).collect();
    if let Some(api) = path.windows(2).position(|w| w == ["api", "v2"]) {
        path.truncate(api);
    }
    let path: String = path
        .iter()
        .filter(|p| **p != "index.html")
        .map(|p| format!("/{p}"))
        .collect();
    Some(format!("{}://{}{port}{path}", u.scheme(), u.host_str()?))
}

/// What `torrents/add` takes: a magnet link, the address of a .torrent file, or an info hash.
pub fn is_link(text: &str) -> bool {
    let text = text.trim();
    let hash =
        matches!(text.len(), 32 | 40 | 64) && text.bytes().all(|b| b.is_ascii_alphanumeric());
    let lower = text.to_ascii_lowercase();
    let starts = ["magnet:?", "http://", "https://", "bc://bt/"]
        .iter()
        .any(|p| lower.starts_with(p) && lower.len() > p.len());
    (hash || starts) && !text.contains(char::is_whitespace)
}

/// `Debug` never prints the password.
#[derive(Clone, PartialEq, Eq)]
pub struct Config {
    url: String,
    username: String,
    password: String,
}

impl Config {
    /// User name and password may be empty, for a qBittorrent that does not ask this phone.
    pub fn new(url: &str, username: &str, password: &str) -> Result<Self> {
        let url = normalize_url(url).ok_or_else(|| {
            Error::new(
                ErrorKind::Config,
                "The address is missing or is not an http(s) address.",
            )
        })?;
        Ok(Self {
            url,
            username: username.trim().to_owned(),
            password: password.to_owned(),
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn username(&self) -> &str {
        &self.username
    }

    /// For storing it. Never log or display it.
    pub fn password(&self) -> &str {
        &self.password
    }

    /// `false`: the password travels readable.
    pub fn is_encrypted(&self) -> bool {
        self.url.starts_with("https://")
    }
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("url", &self.url)
            .finish_non_exhaustive()
    }
}

/// What a restarted app needs to go on without a new login. Secret.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Session {
    /// Name and value as the server set them; the name differs by version and configuration.
    cookies: Vec<(String, String)>,
    /// These credentials were wrong. Trying again and again would get the phone banned.
    rejected: bool,
}

impl Session {
    pub fn secrets(&self) -> impl Iterator<Item = &str> {
        self.cookies.iter().map(|c| c.1.as_str())
    }

    fn take_cookies(&mut self, headers: &HeaderMap) {
        for line in headers.get_all("set-cookie") {
            let pair = line.to_str().ok().and_then(|l| l.split(';').next());
            let Some((name, value)) = pair.and_then(|p| p.split_once('=')) else {
                continue;
            };
            let (name, value) = (name.trim(), value.trim());
            self.cookies.retain(|c| c.0 != name);
            if !value.is_empty() {
                self.cookies.push((name.to_owned(), value.to_owned()));
            }
        }
    }

    fn header(&self) -> Option<HeaderValue> {
        let pairs: Vec<String> = self
            .cookies
            .iter()
            .map(|(n, v)| format!("{n}={v}"))
            .collect();
        let mut value = HeaderValue::from_str(&pairs.join("; ")).ok()?;
        value.set_sensitive(true);
        (!pairs.is_empty()).then_some(value)
    }
}

struct Answer {
    status: u16,
    text: String,
    /// A proxy with a login of its own says so in this header; qBittorrent never sends it.
    asks_login: bool,
    location: bool,
}

struct Inner {
    config: Config,
    http: ureq::Agent,
    session: Mutex<Session>,
    /// Held while signing in, so that requests that fail together lead to one login.
    login: Mutex<()>,
}

/// Cheap to clone. Signs in when needed, at most once per request.
#[derive(Clone)]
pub struct Client(Arc<Inner>);

impl Client {
    pub fn new(config: Config, session: Session) -> Self {
        // The app's one TLS policy: whatever Android trusts, user-installed CAs included.
        let http = jellyglass_core::http::agent(USER_AGENT, Some(TIMEOUT));
        Self(Arc::new(Inner {
            config,
            http,
            session: Mutex::new(session),
            login: Mutex::default(),
        }))
    }

    pub fn config(&self) -> &Config {
        &self.0.config
    }

    /// Changes as the server hands out cookies: store it when it does.
    pub fn session(&self) -> Session {
        self.lock().clone()
    }

    pub fn is(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    fn lock(&self) -> MutexGuard<'_, Session> {
        self.0.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn transport_error(&self, e: ureq::Error) -> Error {
        let timed_out = matches!(&e, ureq::Error::Timeout(_))
            || matches!(&e, ureq::Error::Io(io) if io.kind() == std::io::ErrorKind::TimedOut);
        if timed_out {
            return Error::new(ErrorKind::Timeout, "No answer.");
        }
        let text = e.to_string();
        let lower = text.to_ascii_lowercase();
        let tls = ["certificate", "tls", "handshake"]
            .iter()
            .any(|w| lower.contains(w));
        let kind = if tls {
            ErrorKind::Tls
        } else {
            ErrorKind::Network
        };
        Error::new(kind, format!("{text}."))
    }

    /// One request with the cookies of `session`. `form`: POST these fields.
    fn send(&self, path: &str, form: Option<&[(&str, &str)]>, session: &Session) -> Result<Answer> {
        let method = if form.is_some() {
            Method::POST
        } else {
            Method::GET
        };
        let mut req = Request::builder()
            .method(method)
            .uri(format!("{}/api/v2/{path}", self.0.config.url));
        if let Some(cookies) = session.header() {
            req = req.header("Cookie", cookies);
        }
        let agent = &self.0.http;
        macro_rules! run {
            ($body:expr) => {{
                let req = req
                    .body($body)
                    .map_err(|_| Error::new(ErrorKind::Config, "This address can't be used."))?;
                agent.run(
                    agent
                        .configure_request(req)
                        // Never carry the password or the cookie to another address.
                        .max_redirects(0)
                        .max_redirects_will_error(false)
                        .http_status_as_error(false)
                        .timeout_global(Some(TIMEOUT))
                        .build(),
                )
            }};
        }
        let result = match form {
            Some(fields) => {
                req = req.header("Content-Type", "application/x-www-form-urlencoded");
                run!(form_urlencoded::Serializer::new(String::new())
                    .extend_pairs(fields)
                    .finish())
            }
            None => run!(()),
        };
        let mut res = result.map_err(|e| self.transport_error(e))?;
        let text = res
            .body_mut()
            .with_config()
            .limit(MAX_BYTES)
            .read_to_string()
            .map_err(|e| self.transport_error(e))?;
        let status = res.status().as_u16();
        // An old request's answer must not bring back a session that was replaced meanwhile.
        let mut now = self.lock();
        if status < 400 && now.cookies == session.cookies {
            now.take_cookies(res.headers());
        }
        Ok(Answer {
            status,
            text,
            asks_login: res.headers().contains_key("www-authenticate"),
            location: res.status().is_redirection(),
        })
    }

    /// What every answer can go wrong with. 403 and what is particular to a request stay `Ok`.
    fn check(&self, a: Answer) -> Result<Answer> {
        let odd = |text: &str| Err(Error::new(ErrorKind::NotQbittorrent, text));
        match a.status {
            _ if a.location => odd("The server sends the app to another address (perhaps https)."),
            401 | 407 if a.asks_login => Err(Error::new(ErrorKind::ProxyLogin, "HTTP 401")),
            401 => Err(Error::new(ErrorKind::HostRefused, "HTTP 401")),
            502..=504 => Err(Error::new(
                ErrorKind::Unavailable,
                format!("HTTP {}.", a.status),
            )),
            200..=299 if a.text.trim_start().starts_with('<') => {
                odd("It answered with a web page.")
            }
            _ => Ok(a),
        }
    }

    /// Replaces the session. Does not try credentials that are known to be wrong.
    fn login(&self) -> Result<()> {
        let c = &self.0.config;
        if c.username.is_empty() && c.password.is_empty() {
            return Err(Error::new(
                ErrorKind::Config,
                "qBittorrent asks for a user name and password.",
            ));
        }
        let wrong = || Error::new(ErrorKind::WrongPassword, "Login failed.");
        if self.lock().rejected {
            return Err(wrong());
        }
        // Without the old cookie: a session that is still good would accept any password.
        let empty = Session::default();
        *self.lock() = empty.clone();
        let form = [
            ("username", c.username.as_str()),
            ("password", c.password.as_str()),
        ];
        let a = self.send("auth/login", Some(&form), &empty)?;
        let refused = match a.status {
            // Callers know that the Host header is fine, so this is about the password.
            401 => !a.asks_login,
            200 => a.text.trim() == "Fails.",
            _ => false,
        };
        if refused {
            self.lock().rejected = true;
            return Err(wrong());
        }
        if a.status == 403 {
            return Err(Error::new(ErrorKind::Banned, "HTTP 403"));
        }
        let a = self.check(a)?;
        let accepted = a.status == 204 || (a.status == 200 && a.text.trim() == "Ok.");
        if !accepted {
            return Err(Error::new(
                ErrorKind::NotQbittorrent,
                format!(
                    "Its answer to the login was not understood (HTTP {}).",
                    a.status
                ),
            ));
        }
        Ok(())
    }

    /// Send, and if there is no session (any more), sign in once and send again.
    fn request(&self, path: &str, form: Option<&[(&str, &str)]>) -> Result<Answer> {
        let used = self.session();
        let a = self.check(self.send(path, form, &used)?)?;
        if a.status != 403 {
            return Ok(a);
        }
        {
            let _one = self.0.login.lock().unwrap_or_else(|e| e.into_inner());
            if self.session() == used {
                self.login()?;
            }
        }
        let a = self.check(self.send(path, form, &self.session())?)?;
        if a.status == 403 {
            return Err(Error::new(
                ErrorKind::Refused,
                "qBittorrent accepts the password but not the session. Does it, or a proxy, drop its cookie?",
            ));
        }
        Ok(a)
    }

    fn get(&self, path: &str) -> Result<String> {
        let a = self.request(path, None)?;
        match a.status {
            200 => Ok(a.text),
            404 => Err(Error::new(ErrorKind::NotQbittorrent, "HTTP 404.")),
            n => Err(refusal(n, &a.text)),
        }
    }

    fn json(&self, path: &str) -> Result<Value> {
        serde_json::from_str(&self.get(path)?)
            .map_err(|_| Error::new(ErrorKind::NotQbittorrent, "Its answer was not understood."))
    }

    /// Checks address and credentials. For a new client: whether a password was needed can't be
    /// told once there is a session.
    pub fn test(&self) -> Result<Server> {
        // Before the login: from 5.2 on, a wrong Host header and a wrong password both give 401.
        let before = self.check(self.send("app/webapiVersion", None, &self.session())?)?;
        let api = if before.status == 403 {
            self.get("app/webapiVersion")?
        } else if before.status == 200 {
            before.text
        } else {
            let text = format!("HTTP {}.", before.status);
            return Err(Error::new(ErrorKind::NotQbittorrent, text));
        };
        if !api.trim().starts_with("2.") {
            return Err(Error::new(
                ErrorKind::NotQbittorrent,
                "It has no Web API of version 2.",
            ));
        }
        Ok(Server {
            version: self.get("app/version")?.trim().chars().take(40).collect(),
            open: before.status == 200,
        })
    }

    /// What changed since the answer `rid`, or everything if the server no longer knows that one.
    pub fn sync(&self, rid: i64) -> Result<Delta> {
        let answer = self.json(&format!("sync/maindata?rid={rid}"))?;
        Delta::parse(answer)
            .ok_or_else(|| Error::new(ErrorKind::NotQbittorrent, "Its answer was not understood."))
    }

    pub fn details(&self, hash: &str) -> Result<Details> {
        let hash: String = form_urlencoded::byte_serialize(hash.as_bytes()).collect();
        let gone = |e: Error| match e.kind {
            ErrorKind::NotQbittorrent if e.message == "HTTP 404." => {
                Error::new(ErrorKind::NotFound, "")
            }
            _ => e,
        };
        Ok(Details {
            files: files(
                &self
                    .json(&format!("torrents/files?hash={hash}"))
                    .map_err(gone)?,
            ),
            trackers: trackers(
                &self
                    .json(&format!("torrents/trackers?hash={hash}"))
                    .map_err(gone)?,
            ),
        })
    }

    fn command(&self, path: &str, form: &[(&str, &str)]) -> Result<()> {
        let a = self.request(path, Some(form))?;
        match a.status {
            200..=299 => Ok(()),
            n => Err(refusal(n, &a.text)),
        }
    }

    pub fn act(&self, action: &Action) -> Result<()> {
        let on = |b: bool| if b { "true" } else { "false" };
        let bytes = |l: &Limit| l.unwrap_or(0).to_string();
        match action {
            Action::Pause(h) => self.either("torrents/stop", "torrents/pause", h),
            Action::Resume(h) => self.either("torrents/start", "torrents/resume", h),
            Action::ForceStart { hash, on: force } => self.command(
                "torrents/setForceStart",
                &[("hashes", hash), ("value", on(*force))],
            ),
            Action::Recheck(h) => self.command("torrents/recheck", &[("hashes", h)]),
            Action::Reannounce(h) => self.command("torrents/reannounce", &[("hashes", h)]),
            Action::Delete { hash, files } => self.command(
                "torrents/delete",
                &[("hashes", hash), ("deleteFiles", on(*files))],
            ),
            Action::Move { hash, to } => {
                let path = match to {
                    QueueMove::Top => "torrents/topPrio",
                    QueueMove::Up => "torrents/increasePrio",
                    QueueMove::Down => "torrents/decreasePrio",
                    QueueMove::Bottom => "torrents/bottomPrio",
                };
                self.command(path, &[("hashes", hash)])
            }
            Action::Limit {
                hash,
                direction,
                limit,
            } => {
                let path = match direction {
                    Direction::Down => "torrents/setDownloadLimit",
                    Direction::Up => "torrents/setUploadLimit",
                };
                self.command(path, &[("hashes", hash), ("limit", &bytes(limit))])
            }
            Action::GlobalLimit { direction, limit } => {
                let path = match direction {
                    Direction::Down => "transfer/setDownloadLimit",
                    Direction::Up => "transfer/setUploadLimit",
                };
                self.command(path, &[("limit", &bytes(limit))])
            }
            Action::AlternativeLimits(want) => {
                // Old versions can only toggle.
                if (self.get("transfer/speedLimitsMode")?.trim() == "1") == *want {
                    return Ok(());
                }
                self.command("transfer/toggleSpeedLimitsMode", &[])
            }
            Action::Add {
                link,
                category,
                paused,
            } => self.add(link.trim(), category, *paused),
        }
    }

    /// 5.0 renamed two commands; whichever is unknown gives 404.
    fn either(&self, new: &str, old: &str, hash: &str) -> Result<()> {
        let form = [("hashes", hash)];
        let a = self.request(new, Some(&form))?;
        match a.status {
            200..=299 => Ok(()),
            404 => self.command(old, &form),
            n => Err(refusal(n, &a.text)),
        }
    }

    fn add(&self, link: &str, category: &str, paused: bool) -> Result<()> {
        let refused = || {
            Error::new(
                ErrorKind::Refused,
                "qBittorrent did not take it. The link may be wrong, or the torrent is already there.",
            )
        };
        if !is_link(link) {
            return Err(refused());
        }
        let mut form = vec![("urls", link)];
        if !category.is_empty() {
            form.push(("category", category));
        }
        if paused {
            form.extend([("paused", "true"), ("stopped", "true")]); // up to 4.6, from 5.0
        }
        let a = self.request("torrents/add", Some(&form))?;
        match a.status {
            200..=299 if a.text.trim() != "Fails." => Ok(()),
            200..=299 | 409 | 415 => Err(refused()),
            n => Err(refusal(n, &a.text)),
        }
    }

    /// Ends the session on the server, if there is one.
    pub fn logout(&self) -> Result<()> {
        let session = std::mem::take(&mut *self.lock());
        if !session.cookies.is_empty() {
            self.send("auth/logout", Some(&[]), &session)?;
        }
        Ok(())
    }
}

fn refusal(status: u16, text: &str) -> Error {
    let said: String = text.trim().chars().take(200).collect();
    let message = match (status, said.is_empty() || said.starts_with('<')) {
        (_, true) => format!("qBittorrent refused it (HTTP {status})."),
        (_, false) => format!("qBittorrent refused it: {said}"),
    };
    Error::new(ErrorKind::Refused, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        for (input, want) in [
            ("192.168.1.5:8080/", Some("http://192.168.1.5:8080")),
            (" https://u:p@Host/qbit/?x#y ", Some("https://host/qbit")),
            (
                "https://host/qbit/api/v2/app/version",
                Some("https://host/qbit"),
            ),
            ("http://host/index.html", Some("http://host")),
            ("[fd00::1]:8080", Some("http://[fd00::1]:8080")),
            ("ftp://host", None),
            ("", None),
        ] {
            assert_eq!(normalize_url(input).as_deref(), want, "{input}");
        }
    }

    #[test]
    fn links() {
        for good in [
            "magnet:?xt=urn:btih:abc&dn=x",
            "https://h/a.torrent",
            "0123456789abcdef0123456789abcdef01234567",
        ] {
            assert!(is_link(good), "{good}");
        }
        for bad in ["", "a film", "magnet:?", "/home/x.torrent", "https://a b"] {
            assert!(!is_link(bad), "{bad}");
        }
    }

    #[test]
    fn secrets_are_not_printed() {
        let c = Config::new("h", "me", "hunter22").unwrap();
        assert!(!format!("{c:?}").contains("hunter22"));
    }
}
