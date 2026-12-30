use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use ureq::http::{HeaderValue, Method, Request, Response};
use url::Url;

use crate::error::{redact, ArrError, ErrorKind};
use crate::types::{Image, ImageSource, Series, Service};

const USER_AGENT: &str = concat!("Jellyglass/", env!("CARGO_PKG_VERSION"));
const MAX_JSON_BYTES: u64 = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

pub const TIMEOUT: Duration = Duration::from_secs(10);
/// An interactive search asks every indexer live.
pub const RELEASE_SEARCH_TIMEOUT: Duration = Duration::from_secs(90);
pub const RELEASE_GRAB_TIMEOUT: Duration = Duration::from_secs(30);

/// `192.168.1.5:7878/` -> `http://192.168.1.5:7878`; `https://host/radarr/api/v3` -> `https://host/radarr`.
/// Adds `http://` when missing and drops user info, query, hash, trailing slashes and a pasted
/// `/api` or `/api/vN`. `None` when the input is not an http(s) URL.
pub fn normalize_url(input: &str) -> Option<String> {
    let s = input.trim();
    if s.is_empty() {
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
    let mut segments: Vec<&str> = u.path().split('/').filter(|p| !p.is_empty()).collect();
    let is_api = |p: &str| p.eq_ignore_ascii_case("api");
    let is_version = |p: &str| {
        p.len() > 1 && p.starts_with(['v', 'V']) && p[1..].bytes().all(|b| b.is_ascii_digit())
    };
    let n = segments.len();
    if n >= 2 && is_api(segments[n - 2]) && is_version(segments[n - 1]) {
        segments.truncate(n - 2);
    } else if n >= 1 && is_api(segments[n - 1]) {
        segments.truncate(n - 1);
    }
    let path: String = segments.iter().map(|p| format!("/{p}")).collect();
    Some(format!("{}://{host}{port}{path}", u.scheme()))
}

/// Connection settings for one server. `Debug` never prints the key.
#[derive(Clone, PartialEq, Eq)]
pub struct ArrConfig {
    url: String,
    api_key: String,
}

impl ArrConfig {
    pub fn new(service: Service, url: &str, api_key: &str) -> Result<Self, ArrError> {
        let key = api_key.trim();
        let url = normalize_url(url).ok_or_else(|| {
            ArrError::new(
                service,
                ErrorKind::Config,
                "The address is missing or is not an http(s) URL.",
            )
        })?;
        if key.is_empty() || HeaderValue::from_str(key).is_err() {
            return Err(ArrError::new(
                service,
                ErrorKind::Config,
                "The API key is missing or malformed.",
            ));
        }
        Ok(ArrConfig {
            url,
            api_key: key.to_string(),
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    /// `false` for plain http: the UI says "not encrypted", the key travels in clear text.
    pub fn is_encrypted(&self) -> bool {
        self.url.starts_with("https://")
    }

    /// For persisting the setting. Never log or display it.
    pub fn api_key(&self) -> &str {
        &self.api_key
    }
}

impl fmt::Debug for ArrConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ArrConfig")
            .field("url", &self.url)
            .field("api_key", &"***")
            .finish()
    }
}

pub(crate) type SeriesMap = Arc<HashMap<i64, Series>>;

struct Inner {
    service: Service,
    config: ArrConfig,
    http: ureq::Agent,
    series_cache: Mutex<Option<(Instant, SeriesMap)>>,
}

/// Blocking client for one Radarr or Sonarr server. Cheap to clone and `Send + Sync`;
/// call it from a worker thread.
#[derive(Clone)]
pub struct ArrClient {
    inner: Arc<Inner>,
}

impl fmt::Debug for ArrClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ArrClient")
            .field("service", &self.inner.service)
            .field("config", &self.inner.config)
            .finish()
    }
}

impl ArrClient {
    /// Uses the app's shared TLS setup, so user-installed CAs are trusted on Android.
    pub fn new(service: Service, config: ArrConfig) -> Self {
        let agent = jellyglass_core::http::agent(USER_AGENT, Some(TIMEOUT));
        Self::with_agent(service, config, agent)
    }

    /// Like [`Self::new`] with a caller-supplied agent. Redirects, status handling and timeouts are
    /// overridden on every request.
    pub fn with_agent(service: Service, config: ArrConfig, agent: ureq::Agent) -> Self {
        ArrClient {
            inner: Arc::new(Inner {
                service,
                config,
                http: agent,
                series_cache: Mutex::new(None),
            }),
        }
    }

    pub fn service(&self) -> Service {
        self.inner.service
    }

    pub fn config(&self) -> &ArrConfig {
        &self.inner.config
    }

    pub(crate) fn error(&self, kind: ErrorKind, message: impl AsRef<str>) -> ArrError {
        ArrError::new(self.inner.service, kind, self.clean(message.as_ref()))
    }

    fn clean(&self, text: &str) -> String {
        redact(text, &[&self.inner.config.api_key])
    }

    fn key_header(&self) -> HeaderValue {
        // Validated in `ArrConfig::new`.
        let mut v = HeaderValue::from_str(&self.inner.config.api_key)
            .unwrap_or_else(|_| HeaderValue::from_static(""));
        v.set_sensitive(true);
        v
    }

    fn transport_error(&self, e: ureq::Error, timeout: Duration) -> ArrError {
        let timed_out = matches!(&e, ureq::Error::Timeout(_))
            || matches!(&e, ureq::Error::Io(io) if io.kind() == std::io::ErrorKind::TimedOut);
        if timed_out {
            return self.error(
                ErrorKind::Timeout,
                format!("No answer within {} s.", timeout.as_secs()),
            );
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
        self.error(
            kind,
            format!("Could not connect to {}: {text}", self.inner.config.url),
        )
    }

    /// Sends one request without following redirects or turning statuses into errors.
    fn send(
        &self,
        method: Method,
        url: &str,
        with_key: bool,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Response<ureq::Body>, ArrError> {
        let mut req = Request::builder()
            .method(method)
            .uri(url)
            .header("Accept", "application/json");
        if with_key {
            req = req.header("X-Api-Key", self.key_header());
        }
        if body.is_some() {
            req = req.header("Content-Type", "application/json");
        }
        let invalid = |_| self.error(ErrorKind::Config, "Invalid address.");
        let agent = &self.inner.http;
        macro_rules! run {
            ($request:expr) => {
                agent.run(
                    agent
                        .configure_request($request)
                        .max_redirects(0)
                        .max_redirects_will_error(false)
                        .http_status_as_error(false)
                        .timeout_global(Some(timeout))
                        .timeout_recv_response(Some(timeout))
                        .timeout_recv_body(Some(timeout))
                        .build(),
                )
            };
        }
        let result = match body {
            Some(b) => run!(req.body(b.to_string()).map_err(invalid)?),
            None => run!(req.body(()).map_err(invalid)?),
        };
        result.map_err(|e| self.transport_error(e, timeout))
    }

    /// `path` starts with `/` and is relative to `/api/v3`.
    pub(crate) fn request(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Value, ArrError> {
        let url = format!("{}/api/v3{path}", self.inner.config.url);
        let mut url =
            Url::parse(&url).map_err(|_| self.error(ErrorKind::Config, "Invalid address."))?;
        if !query.is_empty() {
            url.query_pairs_mut()
                .extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        }
        let mut res = self.send(method, url.as_str(), true, body, timeout)?;
        let status = res.status();
        let content_type = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .unwrap_or("text")
            .to_string();
        // Large libraries exceed ureq's 10 MB default.
        let text = res
            .body_mut()
            .with_config()
            .limit(MAX_JSON_BYTES)
            .read_to_string()
            .map_err(|e| self.transport_error(e, timeout))?;
        let code = status.as_u16();
        if code == 401 || code == 403 {
            return Err(self
                .error(ErrorKind::Auth, "API key rejected.")
                .with_status(code));
        }
        if status.is_redirection() {
            return Err(self
                .error(
                    ErrorKind::BadResponse,
                    "The server redirected the request. Use the final address (https, URL base).",
                )
                .with_status(code));
        }
        let parsed: Option<Value> = serde_json::from_str(&text).ok();
        if !status.is_success() {
            return Err(self.status_error(code, path, &url, parsed.as_ref(), &text));
        }
        if text.trim().is_empty() {
            return Ok(Value::Null);
        }
        match parsed {
            Some(v) => Ok(v),
            None => Err(self
                .error(
                    ErrorKind::BadResponse,
                    format!("Expected JSON from {url} but got {content_type}."),
                )
                .with_status(code)),
        }
    }

    fn status_error(
        &self,
        code: u16,
        path: &str,
        url: &Url,
        body: Option<&Value>,
        text: &str,
    ) -> ArrError {
        let msgs = messages_from(body, text);
        let structured = body.is_some_and(|b| b.is_object() || b.is_array());
        if code == 404 && (path == "/system/status" || !structured) {
            return self
                .error(ErrorKind::NotFound, format!("Not found: {url}"))
                .with_status(code);
        }
        let first = msgs
            .first()
            .cloned()
            .unwrap_or_else(|| format!("HTTP {code}"));
        let kind = if (code == 400 || code == 409) && looks_like_exists(body, &msgs) {
            ErrorKind::Exists
        } else if code == 404 {
            ErrorKind::NotFound
        } else {
            ErrorKind::Http
        };
        let mut err = self.error(kind, first).with_status(code);
        err.details = msgs.iter().skip(1).map(|m| self.clean(m)).collect();
        err
    }

    pub(crate) fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Value, ArrError> {
        self.request(Method::GET, path, query, None, TIMEOUT)
    }

    pub(crate) fn cached_series(&self) -> Option<SeriesMap> {
        let cache = self
            .inner
            .series_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache
            .as_ref()
            .filter(|(at, _)| at.elapsed() < Duration::from_secs(60))
            .map(|(_, m)| m.clone())
    }

    pub(crate) fn store_series(&self, map: SeriesMap) {
        let mut cache = self
            .inner
            .series_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *cache = Some((Instant::now(), map));
    }

    pub(crate) fn clear_series_cache(&self) {
        *self
            .inner
            .series_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// Where to load artwork of the given cover type ("poster", "fanart", "banner") from.
    pub fn image_source(&self, images: &[Image], cover_type: &str) -> Option<ImageSource> {
        let img = images
            .iter()
            .find(|i| i.cover_type == cover_type)
            .or_else(|| {
                if cover_type == "poster" {
                    None
                } else {
                    images.first()
                }
            })?;
        if let Some(remote) = &img.remote_url {
            return Some(ImageSource {
                authenticated: self.same_origin(remote),
                url: remote.clone(),
            });
        }
        let local = img.url.as_ref()?;
        let url = if Url::parse(local).is_ok_and(|u| u.has_host()) {
            local.clone()
        } else {
            let base = Url::parse(&self.inner.config.url).ok()?;
            let base_path = base.path().trim_end_matches('/');
            let origin = base.origin().ascii_serialization();
            let slash = if local.starts_with('/') { "" } else { "/" };
            let local = format!("{slash}{local}");
            if base_path.is_empty() || local.starts_with(&format!("{base_path}/")) {
                format!("{origin}{local}")
            } else {
                format!("{origin}{base_path}{local}")
            }
        };
        Some(ImageSource {
            authenticated: self.same_origin(&url),
            url,
        })
    }

    fn same_origin(&self, url: &str) -> bool {
        match (Url::parse(url), Url::parse(&self.inner.config.url)) {
            (Ok(a), Ok(b)) => a.origin() == b.origin(),
            _ => false,
        }
    }

    /// Downloads artwork. The key is sent (as a header) only to the configured server's origin,
    /// whatever `source.authenticated` says.
    pub fn fetch_image(&self, source: &ImageSource) -> Result<Vec<u8>, ArrError> {
        let with_key = self.same_origin(&source.url);
        let mut res = self.send(Method::GET, &source.url, with_key, None, TIMEOUT)?;
        let code = res.status().as_u16();
        if !res.status().is_success() {
            let kind = match code {
                401 | 403 => ErrorKind::Auth,
                404 => ErrorKind::NotFound,
                _ => ErrorKind::Http,
            };
            return Err(self
                .error(kind, format!("Image request failed (HTTP {code})."))
                .with_status(code));
        }
        res.body_mut()
            .with_config()
            .limit(MAX_IMAGE_BYTES)
            .read_to_vec()
            .map_err(|e| self.transport_error(e, TIMEOUT))
    }
}

fn messages_from(body: Option<&Value>, text: &str) -> Vec<String> {
    let field = |v: &Value, keys: &[&str]| {
        keys.iter()
            .find_map(|k| v.get(k).and_then(Value::as_str))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    match body {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|e| match e {
                Value::String(s) => Some(s.clone()),
                _ => field(e, &["errorMessage", "message"]),
            })
            .collect(),
        Some(v @ Value::Object(_)) => field(v, &["message", "error", "description"])
            .into_iter()
            .collect(),
        Some(Value::String(s)) => vec![s.chars().take(300).collect()],
        _ if !text.is_empty() && !text.trim_start().starts_with('<') => {
            vec![text.chars().take(300).collect()]
        }
        _ => Vec::new(),
    }
}

fn looks_like_exists(body: Option<&Value>, msgs: &[String]) -> bool {
    let code = body.and_then(Value::as_array).is_some_and(|a| {
        a.iter()
            .filter_map(|e| e.get("errorCode").and_then(Value::as_str))
            .any(|c| c.to_ascii_lowercase().contains("exists"))
    });
    code || msgs.iter().any(|m| {
        let m = m.to_ascii_lowercase();
        [
            "already added",
            "already been added",
            "already exists",
            "already been exists",
            "already in",
        ]
        .iter()
        .any(|p| m.contains(p))
    })
}
