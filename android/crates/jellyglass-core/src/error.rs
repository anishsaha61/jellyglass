use thiserror::Error;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Error, Clone, PartialEq)]
pub enum Error {
    #[error("{0} is not a valid server address")]
    InvalidUrl(String),
    /// The server's certificate is not trusted by the device.
    #[error("certificate not trusted: {0}")]
    Certificate(String),
    #[error("network error: {0}")]
    Network(String),
    #[error("not authorized")]
    Unauthorized,
    #[error("server answered {status} for {path}")]
    Http { status: u16, path: String },
    #[error("unexpected answer from server: {0}")]
    Decode(String),
    #[error("storage error: {0}")]
    Storage(String),
}

impl Error {
    /// Text to show a person: what happened and what to do about it.
    pub fn user_message(&self) -> String {
        match self {
            Error::InvalidUrl(u) => format!("\u{201c}{u}\u{201d} is not a server address. Example: https://192.168.0.111:18096"),
            Error::Certificate(_) => "The server's certificate is not trusted. Install your Caddy root CA in Android Settings \u{2192} Security \u{2192} Install a certificate \u{2192} CA certificate, then try again.".into(),
            Error::Network(_) => "Can't reach the server. Check the address and that this phone is on the same network or VPN.".into(),
            Error::Unauthorized => "Your sign-in has expired. Sign in again.".into(),
            Error::Http { status, .. } => format!("The server answered with an error ({status})."),
            Error::Decode(_) => "That address answered, but not like a Jellyfin server.".into(),
            Error::Storage(_) => "Couldn't save data on this phone.".into(),
        }
    }

    pub(crate) fn from_ureq(e: ureq::Error) -> Self {
        let text = e.to_string();
        let lower = text.to_ascii_lowercase();
        if matches!(e, ureq::Error::BadUri(_)) {
            Error::InvalidUrl(text)
        } else if lower.contains("certificate") || lower.contains("unknownissuer") {
            Error::Certificate(text)
        } else {
            Error::Network(text)
        }
    }
}
