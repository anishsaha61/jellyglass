use std::fmt;

use crate::types::Service;

/// Replaces `apikey=` query values and every occurrence of the given keys with `***`.
pub fn redact(text: &str, keys: &[&str]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    // ASCII lower-casing keeps byte offsets identical to `rest`.
    while let Some(i) = rest.to_ascii_lowercase().find("apikey=") {
        let start = i + "apikey=".len();
        out.push_str(&rest[..start]);
        out.push_str("***");
        let tail = &rest[start..];
        let end = tail
            .find(|c: char| c == '&' || c == '#' || c.is_whitespace() || c == '"')
            .unwrap_or(tail.len());
        rest = &tail[end..];
    }
    out.push_str(rest);
    for k in keys {
        if k.len() >= 4 {
            out = out.replace(k, "***");
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// Address or API key missing / unusable.
    Config,
    /// Unreachable host, wrong port, DNS.
    Network,
    /// Certificate or TLS handshake failure (typically a private CA the app does not trust).
    Tls,
    Timeout,
    /// HTTP 401 / 403.
    Auth,
    /// 404: wrong base URL, not a v3 API, or the resource is gone.
    NotFound,
    /// Any other error status.
    Http,
    /// Not the JSON expected (HTML login page, redirect, another app).
    BadResponse,
    /// The movie / series is already added.
    Exists,
}

/// Every message in here has already had the API key removed.
#[derive(Debug, Clone)]
pub struct ArrError {
    pub service: Service,
    pub kind: ErrorKind,
    pub status: Option<u16>,
    pub message: String,
    /// Further server-side validation messages.
    pub details: Vec<String>,
}

impl ArrError {
    pub(crate) fn new(service: Service, kind: ErrorKind, message: impl Into<String>) -> Self {
        ArrError {
            service,
            kind,
            status: None,
            message: message.into(),
            details: Vec::new(),
        }
    }

    pub(crate) fn with_status(mut self, status: u16) -> Self {
        self.status = Some(status);
        self
    }

    /// Server messages joined, without bare "HTTP 500" placeholders.
    fn server_message(&self) -> String {
        std::iter::once(&self.message)
            .chain(&self.details)
            .filter(|m| !m.is_empty() && !m.starts_with("HTTP "))
            .cloned()
            .collect::<Vec<_>>()
            .join(" ")
    }

    fn http_suffix(&self) -> String {
        self.status
            .map(|s| format!(" (HTTP {s})"))
            .unwrap_or_default()
    }

    /// Plain-English explanation for "Test connection" and error states.
    pub fn explain(&self) -> Explanation {
        let name = self.service.label();
        let port = self.service.default_port();
        let ex = |title: String, detail: String, fixes: Vec<String>| Explanation {
            title,
            detail,
            fixes,
        };
        match self.kind {
            ErrorKind::Config => ex(
                format!("{name} is not set up"),
                self.message.clone(),
                vec![format!("Enter the {name} address and API key in Settings.")],
            ),
            ErrorKind::Network => ex(
                format!("Can't reach {name}"),
                self.message.clone(),
                vec![
                    format!("Check the address and port ({name}'s default port is {port}) and that {name} is running."),
                    "Make sure this device is on the same network (or VPN) as the server.".into(),
                ],
            ),
            ErrorKind::Tls => ex(
                "Secure connection failed".into(),
                self.message.clone(),
                vec![
                    "If the server uses your own certificate authority, install that CA certificate on this device.".into(),
                    "Check that the certificate matches the address and has not expired.".into(),
                ],
            ),
            ErrorKind::Timeout => ex(
                format!("{name} did not answer in time"),
                self.message.clone(),
                vec![format!("Check the address and that {name} is not busy."), "Try again.".into()],
            ),
            ErrorKind::Auth => ex(
                "Invalid API key".into(),
                format!("{name} rejected the API key{}.", self.http_suffix()),
                vec![format!("Copy the key from {name} > Settings > General > Security > API Key.")],
            ),
            ErrorKind::NotFound => ex(
                "Wrong address or API version".into(),
                format!("{name} answered 404. Either the address is missing the URL base, or this is not {name} v3 or newer."),
                vec![format!("If {name} has a URL base (Settings > General > URL Base), include it in the address.")],
            ),
            ErrorKind::BadResponse => ex(
                format!("That address doesn't look like {name}"),
                self.message.clone(),
                vec![format!("Point it at {name} itself (default port {port}), not at Jellyfin, a dashboard or a login page.")],
            ),
            ErrorKind::Exists => ex(format!("Already in {name}"), self.message.clone(), Vec::new()),
            ErrorKind::Http => ex(
                format!("{name} returned an error{}", self.http_suffix()),
                std::iter::once(&self.message).chain(&self.details).cloned().collect::<Vec<_>>().join(" "),
                vec![format!("Try again. If it keeps failing, check the logs in {name} (System > Logs).")],
            ),
        }
    }

    /// Like [`Self::explain`], worded for a failed interactive search.
    pub fn explain_search(&self) -> Explanation {
        let name = self.service.label();
        match self.kind {
            ErrorKind::Timeout => Explanation {
                title: "The search took too long".into(),
                detail: format!(
                    "{name} did not finish asking your indexers within {} s.",
                    crate::RELEASE_SEARCH_TIMEOUT.as_secs()
                ),
                fixes: vec![format!(
                    "One of {name}'s indexers is probably slow or down. Try again, or check Settings > Indexers."
                )],
            },
            ErrorKind::Http | ErrorKind::NotFound => {
                let msg = self.server_message();
                Explanation {
                    title: format!("{name} couldn't search"),
                    detail: if msg.is_empty() {
                        format!("{name} answered with an error{}.", self.http_suffix())
                    } else {
                        msg
                    },
                    fixes: vec![format!("Check the logs in {name} (System > Logs) and your indexers.")],
                }
            }
            _ => self.explain(),
        }
    }

    /// One plain sentence for a failed grab.
    pub fn explain_grab(&self) -> String {
        let name = self.service.label();
        match self.kind {
            ErrorKind::NotFound => format!("{name} no longer has this release cached. Refresh the list and try again."),
            ErrorKind::Timeout => format!("{name} did not answer in time. Check the queue before trying again, it may have gone through."),
            ErrorKind::Http => {
                let msg = self.server_message();
                if msg.is_empty() {
                    format!("{name} could not send it to the download client{}.", self.http_suffix())
                } else {
                    format!("{name} refused it: {msg}")
                }
            }
            _ => self.explain().title,
        }
    }
}

impl fmt::Display for ArrError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.service.label(), self.message)
    }
}

impl std::error::Error for ArrError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Explanation {
    pub title: String,
    pub detail: String,
    pub fixes: Vec<String>,
}
