use std::{fmt, io};

use serde::{Deserialize, Serialize};

/// Machine-readable reason. The UI should branch on this and show `message` only as detail.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum ErrorKind {
    /// 401/403. The job is re-queued by `set_server` with a fresh token.
    Auth,
    /// 404/410: the item is gone from the server.
    NotFound,
    /// No connection, or it kept dropping. Re-queued by `notify_network_available`.
    Network,
    /// The certificate was not accepted (e.g. the user's CA is not configured).
    Tls,
    /// 5xx/429 that outlasted the retries.
    Server,
    /// The server answered with something that is not the requested media.
    BadResponse,
    /// The file on the server is not the one the saved bytes came from. Needs `restart`.
    RemoteChanged,
    /// The size differs from `DownloadSpec::expected_size`, or the finished file is not complete.
    SizeMismatch,
    /// Not enough free space. Saved bytes are kept.
    DiskFull,
    /// Any other file system error (including "file exceeds the file system's limit").
    Storage,
    InvalidSpec,
    AlreadyExists,
    UnknownJob,
    /// The operation does not apply to the job's current status.
    InvalidState,
    /// Another engine already uses this directory.
    Locked,
    Internal,
}

/// Never contains the access token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Error {
    pub kind: ErrorKind,
    pub message: String,
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

impl Error {
    pub(crate) fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    pub(crate) fn unknown(id: &str) -> Self {
        Self::new(ErrorKind::UnknownJob, format!("no download with id {id}"))
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.kind, self.message)
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        let kind = match e.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => ErrorKind::DiskFull,
            _ => ErrorKind::Storage,
        };
        Self::new(kind, e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(target_os = "linux")]
    fn os_errors_are_classified() {
        let kind = |code| Error::from(io::Error::from_raw_os_error(code)).kind;
        assert_eq!(kind(28), ErrorKind::DiskFull); // ENOSPC
        assert_eq!(kind(122), ErrorKind::DiskFull); // EDQUOT
        assert_eq!(kind(27), ErrorKind::Storage); // EFBIG, FAT32 > 4 GiB
    }
}
