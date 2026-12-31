//! One error type for the UI. Feature crates keep their own; this is where they are translated.

use jellyglass_core::redact::redact;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    Offline,
    CertificateUntrusted,
    SignedOut,
    ServerRefused,
    NotFound,
    Unsupported,
    StorageFull,
    Platform,
    Bug,
}

/// What the UI should offer next to the message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    None,
    Retry,
    SignIn,
    OpenSettings,
}

/// Branch on `kind`, show `message`, keep `detail` for diagnostics.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppError {
    pub kind: ErrorKind,
    pub message: String,
    pub action: Action,
    pub detail: String,
}

impl AppError {
    pub fn new(kind: ErrorKind, message: impl Into<String>, detail: impl AsRef<str>) -> Self {
        let action = match kind {
            ErrorKind::Offline | ErrorKind::ServerRefused => Action::Retry,
            ErrorKind::SignedOut => Action::SignIn,
            _ => Action::None,
        };
        Self {
            kind,
            message: message.into(),
            action,
            detail: redact(detail.as_ref()),
        }
    }

    pub fn platform(detail: impl AsRef<str>) -> Self {
        Self::new(
            ErrorKind::Platform,
            "Something went wrong on this phone.",
            detail,
        )
    }
}

impl From<jellyglass_core::Error> for AppError {
    fn from(e: jellyglass_core::Error) -> Self {
        use jellyglass_core::Error as E;
        let kind = match &e {
            E::Network(_) => ErrorKind::Offline,
            E::Certificate(_) => ErrorKind::CertificateUntrusted,
            E::Unauthorized => ErrorKind::SignedOut,
            E::Http { status: 404, .. } => ErrorKind::NotFound,
            // core's own code for "PlaybackInfo offers no way to play this"
            E::Http { status: 415, .. } => ErrorKind::Unsupported,
            E::Http { .. } | E::Decode(_) | E::InvalidUrl(_) => ErrorKind::ServerRefused,
            E::Storage(_) => ErrorKind::Platform,
        };
        let message = match kind {
            ErrorKind::NotFound => "This is no longer on the server.".into(),
            ErrorKind::Unsupported => {
                "The server can't offer this in a form this phone can play.".into()
            }
            _ => e.user_message(),
        };
        Self::new(kind, message, e.to_string())
    }
}

impl From<jellyglass_arr::ArrError> for AppError {
    fn from(e: jellyglass_arr::ArrError) -> Self {
        use jellyglass_arr::ErrorKind as K;
        let kind = match e.kind {
            K::Network | K::Timeout => ErrorKind::Offline,
            K::Tls => ErrorKind::CertificateUntrusted,
            K::NotFound => ErrorKind::NotFound,
            // A wrong API key says nothing about the Jellyfin session, so never SignedOut.
            K::Auth | K::Config | K::Http | K::BadResponse | K::Exists => ErrorKind::ServerRefused,
        };
        let ex = e.explain();
        let mut out = Self::new(
            kind,
            ex.title,
            format!("{} {}", ex.detail, ex.fixes.join(" ")).trim(),
        );
        if matches!(e.kind, K::Auth | K::Config | K::BadResponse | K::NotFound) {
            out.action = Action::OpenSettings;
        }
        out
    }
}

impl From<jellyglass_qbit::Error> for AppError {
    fn from(e: jellyglass_qbit::Error) -> Self {
        use jellyglass_qbit::ErrorKind as K;
        let kind = match e.kind {
            K::Network | K::Timeout | K::Unavailable => ErrorKind::Offline,
            K::Tls => ErrorKind::CertificateUntrusted,
            K::NotFound => ErrorKind::NotFound,
            // Never SignedOut: that is about Jellyfin.
            K::Config | K::WrongPassword | K::Banned | K::HostRefused | K::ProxyLogin
            | K::NotQbittorrent | K::Refused => ErrorKind::ServerRefused,
        };
        let (title, detail) = e.explain();
        let mut out = Self::new(kind, title, detail);
        if matches!(e.kind, K::Config | K::WrongPassword | K::HostRefused | K::ProxyLogin | K::NotQbittorrent) {
            out.action = Action::OpenSettings;
        }
        out
    }
}

impl From<jellyglass_seerr::Error> for AppError {
    fn from(e: jellyglass_seerr::Error) -> Self {
        use jellyglass_seerr::ErrorKind as K;
        let kind = match e.kind {
            K::Network | K::Timeout => ErrorKind::Offline,
            K::Tls => ErrorKind::CertificateUntrusted,
            // Never SignedOut: that is about Jellyfin.
            K::Config | K::Auth | K::NotSeerr | K::Csrf | K::Refused => ErrorKind::ServerRefused,
        };
        let (title, detail) = e.explain();
        let mut out = Self::new(kind, title, detail);
        if matches!(e.kind, K::Config | K::Auth | K::NotSeerr | K::Csrf) {
            out.action = Action::OpenSettings;
        }
        out
    }
}

impl From<jellyglass_downloads::Error> for AppError {
    fn from(e: jellyglass_downloads::Error) -> Self {
        use jellyglass_downloads::ErrorKind as K;
        let (kind, message) = match e.kind {
            K::Auth => (
                ErrorKind::SignedOut,
                "Sign in again to continue this download.",
            ),
            K::NotFound => (ErrorKind::NotFound, "This is no longer on the server."),
            K::Network => (ErrorKind::Offline, "The connection to the server was lost."),
            K::Tls => (
                ErrorKind::CertificateUntrusted,
                "The server's certificate is not trusted.",
            ),
            K::Server | K::BadResponse => (
                ErrorKind::ServerRefused,
                "The server couldn't send this file.",
            ),
            K::RemoteChanged | K::SizeMismatch => (
                ErrorKind::ServerRefused,
                "The file on the server has changed. Start this download again.",
            ),
            K::DiskFull => (
                ErrorKind::StorageFull,
                "Not enough free space on this phone.",
            ),
            K::AlreadyExists => (
                ErrorKind::ServerRefused,
                "This is already in your downloads.",
            ),
            K::Storage | K::Locked => (
                ErrorKind::Platform,
                "Couldn't save this download on the phone.",
            ),
            _ => (ErrorKind::Bug, "The download failed."),
        };
        Self::new(kind, message, e.to_string())
    }
}

impl From<jellyglass_updates::Error> for AppError {
    fn from(e: jellyglass_updates::Error) -> Self {
        use jellyglass_updates::ErrorKind as K;
        let (kind, message) = match e.kind {
            K::Offline | K::Cancelled => (ErrorKind::Offline, "Can't reach GitHub, where updates come from. Is this phone on the internet?"),
            K::Tls => (ErrorKind::CertificateUntrusted, "This connection doesn't lead to the real GitHub: its certificate is not trusted."),
            K::RateLimited => (ErrorKind::ServerRefused, "GitHub allows only so many requests per hour from one internet connection. Try again in an hour."),
            K::Server => (ErrorKind::ServerRefused, "GitHub has a problem right now. Try again later."),
            K::BadRelease => (ErrorKind::ServerRefused, "The release on GitHub is incomplete or damaged. Nothing was installed."),
            K::Checksum => (ErrorKind::ServerRefused, "The downloaded file is not the published one. It was deleted and nothing was installed."),
            K::DiskFull => (ErrorKind::StorageFull, "Not enough free space on this phone for the update."),
            K::Storage => (ErrorKind::Platform, "Couldn't save the update on this phone."),
        };
        Self::new(kind, message, e.to_string())
    }
}

impl From<jellyglass_updates::Refusal> for AppError {
    fn from(r: jellyglass_updates::Refusal) -> Self {
        use jellyglass_updates::Refusal as R;
        let message = match r {
            R::OtherApp => "The published file is another app. Nothing was installed.",
            R::OtherSigner => "The published file is not signed with the key of the installed app. Nothing was installed.",
            R::NotNewer => "The published file is an older build than the installed one. Nothing was installed.",
            R::OtherVersion => "The published file is not the version it is said to be. Nothing was installed.",
        };
        Self::new(ErrorKind::ServerRefused, message, format!("{r:?}"))
    }
}

impl From<jellyglass_store::Error> for AppError {
    fn from(e: jellyglass_store::Error) -> Self {
        match e {
            jellyglass_store::Error::Full => Self::new(
                ErrorKind::StorageFull,
                "Not enough free space on this phone.",
                e.to_string(),
            ),
            _ => Self::new(
                ErrorKind::Platform,
                "Couldn't save data on this phone.",
                e.to_string(),
            ),
        }
    }
}
