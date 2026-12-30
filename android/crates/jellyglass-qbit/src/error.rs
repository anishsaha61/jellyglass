use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// Address or credentials missing or unusable.
    Config,
    Network,
    Timeout,
    /// Typically a private CA the phone does not trust.
    Tls,
    /// A proxy answered for a qBittorrent that is not running.
    Unavailable,
    WrongPassword,
    /// Too many failed logins from this address.
    Banned,
    /// qBittorrent does not accept the Host header.
    HostRefused,
    /// Something in front of qBittorrent wants a login of its own.
    ProxyLogin,
    /// Redirect, HTML page, 404: not qBittorrent, or its base path is missing.
    NotQbittorrent,
    /// The torrent is gone.
    NotFound,
    /// qBittorrent said no to an action.
    Refused,
}

/// Messages never contain the password or the session cookie.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    pub kind: ErrorKind,
    pub message: String,
}

impl Error {
    pub(crate) fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    /// What happened and what to do about it.
    pub fn explain(&self) -> (String, String) {
        let (title, detail) = match self.kind {
            ErrorKind::Config => (self.message.as_str(), String::new()),
            ErrorKind::Network => (
                "Can't reach qBittorrent",
                format!("{} Check the address and port (8080 unless you changed it), and that the phone is on the server's network or VPN.", self.message),
            ),
            ErrorKind::Timeout => (
                "qBittorrent did not answer in time",
                "Check the address, and that the phone is on the server's network or VPN.".into(),
            ),
            ErrorKind::Tls => (
                "Secure connection failed",
                format!("{} If the server uses its own certificate authority, install that certificate on this phone.", self.message),
            ),
            ErrorKind::Unavailable => (
                "qBittorrent is not running",
                format!("The proxy in front of it says: {}", self.message),
            ),
            ErrorKind::WrongPassword => (
                "Wrong user name or password",
                "It is not tried again by itself: after a few failures (5 by default) qBittorrent blocks the phone for an hour.".into(),
            ),
            ErrorKind::Banned => (
                "qBittorrent has blocked this phone",
                "There were too many failed sign-ins. The block ends by itself, after an hour by default, or when qBittorrent restarts.".into(),
            ),
            ErrorKind::HostRefused => (
                "qBittorrent refused this address",
                "It checks which name and port it is called by. Use its own port, or in qBittorrent's Web UI options add this name to the server domains or turn off Host header validation.".into(),
            ),
            ErrorKind::ProxyLogin => (
                "Something in front of qBittorrent asks for a login",
                "Its proxy has a password of its own, which Jellyglass can't give. Use an address that leads to qBittorrent directly.".into(),
            ),
            ErrorKind::NotQbittorrent => (
                "This doesn't look like qBittorrent",
                format!("{} Enter the address of its Web UI, with the path if a proxy adds one.", self.message),
            ),
            ErrorKind::NotFound => ("This torrent is no longer in qBittorrent", String::new()),
            ErrorKind::Refused => (self.message.as_str(), String::new()),
        };
        (title.to_owned(), detail)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "qBittorrent: {:?}: {}", self.kind, self.message)
    }
}

impl std::error::Error for Error {}
