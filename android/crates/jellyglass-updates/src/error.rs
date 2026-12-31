use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// GitHub can't be reached, or the connection broke.
    Offline,
    /// The certificate of what claims to be GitHub is not trusted.
    Tls,
    /// GitHub limits requests per address on the internet, which a home or a mobile network shares.
    RateLimited,
    /// GitHub answered with an error.
    Server,
    /// The answer or the release is not what it should be.
    BadRelease,
    /// The file is not the published one.
    Checksum,
    DiskFull,
    Storage,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
    pub kind: ErrorKind,
    pub detail: String,
    /// Unix ms: asking earlier is pointless.
    pub retry_at: Option<i64>,
}

impl Error {
    pub(crate) fn new(kind: ErrorKind, detail: impl Into<String>) -> Self {
        Self { kind, detail: detail.into(), retry_at: None }
    }

    pub(crate) fn transport(e: impl fmt::Display) -> Self {
        let text = e.to_string();
        let lower = text.to_ascii_lowercase();
        let tls = lower.contains("certificate") || lower.contains("unknownissuer");
        Self::new(if tls { ErrorKind::Tls } else { ErrorKind::Offline }, text)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        let full = matches!(e.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded);
        Self::new(if full { ErrorKind::DiskFull } else { ErrorKind::Storage }, e.to_string())
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.kind, self.detail)
    }
}

impl std::error::Error for Error {}
