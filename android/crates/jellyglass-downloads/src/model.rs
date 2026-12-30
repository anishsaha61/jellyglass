use std::{fmt, path::PathBuf, sync::Arc, time::Duration};

use serde::{Deserialize, Serialize};

use crate::{Error, ErrorKind, Result};

/// How the access token is sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthStyle {
    /// `Authorization: MediaBrowser Token="…"`. Preferred: URLs end up in server and proxy access logs.
    #[default]
    Header,
    /// `?ApiKey=…`
    Query,
}

/// Where a server is and how to sign in. Held in memory only: never written to disk, never logged.
#[derive(Clone, PartialEq, Eq)]
pub struct ServerConfig {
    pub server_id: String,
    pub base_url: String,
    pub(crate) token: String,
    pub auth: AuthStyle,
}

impl ServerConfig {
    /// `base_url` is the final address (`https://host[:port][/base]`): credentials do not survive a redirect to
    /// another host or port.
    pub fn new(server_id: impl Into<String>, base_url: impl Into<String>, token: impl Into<String>) -> Self {
        Self { server_id: server_id.into(), base_url: base_url.into(), token: token.into(), auth: AuthStyle::Header }
    }

    pub fn with_auth(mut self, auth: AuthStyle) -> Self {
        self.auth = auth;
        self
    }

    pub(crate) fn redact(&self, message: &str) -> String {
        if self.token.is_empty() {
            return message.to_owned();
        }
        message.replace(&self.token, "***").replace(&percent_encode(&self.token), "***")
    }
}

impl fmt::Debug for ServerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServerConfig")
            .field("server_id", &self.server_id)
            .field("token", &"***")
            .field("auth", &self.auth)
            .finish_non_exhaustive()
    }
}

/// An external subtitle file saved next to the media.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleSpec {
    /// The app's own key, e.g. the Jellyfin stream index.
    pub key: String,
    /// Path and query relative to the server's base URL (Jellyfin's `DeliveryUrl` fits; its token is stripped).
    pub path: String,
    pub file_name: String,
}

/// One download. Persisted, so it holds no credentials: token parameters are stripped from the paths on enqueue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadSpec {
    /// Unique, also the directory name: `[A-Za-z0-9._-]`, at most 128 characters, not starting with a dot.
    pub id: String,
    pub server_id: String,
    pub title: String,
    /// Path and query relative to the server's base URL.
    pub media_path: String,
    pub file_name: String,
    /// If set, a different size on the server is an error. Leave `None` unless the size is known to be current:
    /// Jellyfin's `MediaSource.Size` is stale after a file is replaced until the next library scan.
    #[serde(default)]
    pub expected_size: Option<u64>,
    #[serde(default)]
    pub subtitles: Vec<SubtitleSpec>,
    /// Higher starts first; equal priorities start in the order they were added.
    #[serde(default)]
    pub priority: i32,
    /// Opaque app data (e.g. item JSON for the offline library).
    #[serde(default)]
    pub metadata: String,
}

impl DownloadSpec {
    /// The original file of a Jellyfin video: `/Videos/{item}/stream.{container}?static=true&MediaSourceId=…`.
    pub fn jellyfin_video(
        server_id: impl Into<String>,
        item_id: &str,
        media_source_id: &str,
        container: &str,
        title: impl Into<String>,
    ) -> Self {
        // Jellyfin may report several names ("mov,mp4,m4a"); any one of them selects the static file.
        let container = container.split(',').next().filter(|c| !c.is_empty()).unwrap_or("mkv");
        let (item, source, ext) = (percent_encode(item_id), percent_encode(media_source_id), percent_encode(container));
        Self {
            id: format!("{item_id}-{media_source_id}"),
            server_id: server_id.into(),
            title: title.into(),
            media_path: format!("/Videos/{item}/stream.{ext}?static=true&MediaSourceId={source}"),
            file_name: format!("media.{container}"),
            expected_size: None,
            subtitles: Vec::new(),
            priority: 0,
            metadata: String::new(),
        }
    }

    /// Adds `/Videos/{item}/{source}/Subtitles/{index}/0/Stream.{format}`.
    pub fn with_jellyfin_subtitle(mut self, item_id: &str, media_source_id: &str, index: u32, format: &str) -> Self {
        let (item, source, ext) = (percent_encode(item_id), percent_encode(media_source_id), percent_encode(format));
        self.subtitles.push(SubtitleSpec {
            key: index.to_string(),
            path: format!("/Videos/{item}/{source}/Subtitles/{index}/0/Stream.{ext}"),
            file_name: format!("subtitle.{index}.{format}"),
        });
        self
    }

    pub(crate) fn validate(mut self) -> Result<Self> {
        let invalid = |m: String| Err(Error::new(ErrorKind::InvalidSpec, m));
        if !valid_id(&self.id) {
            return invalid("id must be 1-128 characters of [A-Za-z0-9._-] and not start with a dot".into());
        }
        self.media_path = clean_path(&self.media_path)?;
        let mut names = vec![self.file_name.to_lowercase()];
        for sub in &mut self.subtitles {
            sub.path = clean_path(&sub.path)?;
            names.push(sub.file_name.to_lowercase());
        }
        if let Some(bad) = names.iter().find(|n| !valid_file_name(n)) {
            return invalid(format!("invalid file name {bad:?}"));
        }
        names.sort();
        // Case-insensitive, because Android's shared storage is.
        if names.windows(2).any(|w| w[0] == w[1]) {
            return invalid("file names must be unique within a download".into());
        }
        Ok(self)
    }
}

pub(crate) fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && !id.starts_with('.')
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn valid_file_name(name: &str) -> bool {
    (1..=200).contains(&name.len())
        && !name.starts_with('.')
        && !name.contains(|c: char| c.is_control() || r#"/\:*?"<>|"#.contains(c))
}

/// Accepts only server-relative paths and removes token parameters.
fn clean_path(path: &str) -> Result<String> {
    if !path.starts_with('/') || path.starts_with("//") || path.contains(|c: char| c.is_control() || c == '#' || c == ' ') {
        return Err(Error::new(ErrorKind::InvalidSpec, "paths must be URL-encoded and relative to the server, starting with '/'"));
    }
    let Some((base, query)) = path.split_once('?') else { return Ok(path.to_owned()) };
    let kept: Vec<&str> = query
        .split('&')
        .filter(|pair| {
            let name = percent_decode(pair.split('=').next().unwrap_or_default()).to_lowercase();
            !pair.is_empty() && !matches!(name.as_str(), "apikey" | "api_key" | "token" | "access_token" | "x-emby-token" | "x-mediabrowser-token")
        })
        .collect();
    Ok(if kept.is_empty() { base.to_owned() } else { format!("{base}?{}", kept.join("&")) })
}

pub(crate) fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(high), Some(low)) = (hex(bytes[i + 1]), hex(bytes[i + 2]))
        {
            out.push((high * 16 + low) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Queued,
    Running,
    /// Paused by the user; stays paused across restarts.
    Paused,
    /// The media file is complete. Individual subtitles may still have failed.
    Completed,
    /// See `Snapshot::error`. Saved bytes are kept; `resume` continues.
    Failed,
}

/// What a running job is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Preparing,
    Downloading,
    Verifying,
    Subtitles,
}

/// Why a queued job is not starting, other than waiting for its turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Blocked {
    /// `set_enabled(false)`.
    EngineDisabled,
    /// `set_server` has not been called for this job's server in this process.
    NoServer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SubtitleStatus {
    Pending,
    Done,
    Failed { error: Error },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleSnapshot {
    pub key: String,
    pub path: PathBuf,
    #[serde(flatten)]
    pub status: SubtitleStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Snapshot {
    pub id: String,
    pub server_id: String,
    pub title: String,
    pub metadata: String,
    pub priority: i32,
    pub status: Status,
    /// Only while running.
    pub phase: Option<Phase>,
    /// Only while queued.
    pub blocked: Option<Blocked>,
    /// Media bytes written so far.
    pub downloaded: u64,
    pub total: Option<u64>,
    /// Average over the last few seconds.
    pub bytes_per_second: u64,
    pub eta_seconds: Option<u64>,
    /// Connections currently receiving media.
    pub connections: usize,
    /// Every connection is waiting to reconnect; `error` says why.
    pub retrying: bool,
    pub error: Option<Error>,
    /// Set once the media file is complete and verified.
    pub media_path: Option<PathBuf>,
    pub subtitles: Vec<SubtitleSnapshot>,
    pub added_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    /// Status, priority or error changed (also sent for new jobs).
    Changed { job: Box<Snapshot> },
    /// Sent every `Config::progress_interval` for each running job.
    Progress { job: Box<Snapshot> },
    Removed { id: String },
    /// Nothing is running and nothing can start: a foreground service can stop.
    Idle,
}

/// A directory found at startup whose description could not be read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecoveryIssue {
    pub id: String,
    pub message: String,
}

pub type FreeSpaceFn = Arc<dyn Fn(&std::path::Path) -> std::io::Result<u64> + Send + Sync>;

#[derive(Clone)]
pub struct Config {
    /// Directory owned by the engine.
    pub root: PathBuf,
    /// Parallel connections per download, 1-8.
    pub segments: usize,
    pub max_active_jobs: usize,
    /// Size of one Range request. Raised automatically for very large files.
    pub chunk_size: u64,
    /// How often progress is made durable; bounds what a kill can cost.
    pub checkpoint_interval: Duration,
    pub progress_interval: Duration,
    /// No bytes for this long counts as a lost connection.
    pub stall_timeout: Duration,
    /// Consecutive attempts of one connection without receiving anything before the job fails.
    pub max_retries: u32,
    pub retry_base: Duration,
    pub retry_max: Duration,
    /// Space to leave free on the volume.
    pub min_free_space: u64,
    /// Start queued jobs right after `open` (once their server is set). The Android app uses `false` and calls
    /// `set_enabled(true)` when its foreground service is up.
    pub start_enabled: bool,
    /// Overrides how free space is measured.
    pub free_space: Option<FreeSpaceFn>,
}

impl Config {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            segments: 4,
            max_active_jobs: 1,
            chunk_size: 16 << 20,
            checkpoint_interval: Duration::from_secs(5),
            progress_interval: Duration::from_millis(500),
            stall_timeout: Duration::from_secs(30),
            max_retries: 10,
            retry_base: Duration::from_secs(1),
            retry_max: Duration::from_secs(30),
            min_free_space: 200 << 20,
            start_enabled: true,
            free_space: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_stripped_from_paths() {
        let clean = |p| clean_path(p).unwrap();
        assert_eq!(clean("/a?static=true&ApiKey=SECRET&x=1"), "/a?static=true&x=1");
        assert_eq!(clean("/a?api_key=SECRET"), "/a");
        assert_eq!(clean("/a?Api%4Bey=SECRET&b"), "/a?b");
        for bad in ["http://evil/a", "//evil/a", "a", "/a b", "/a\r\nX: y"] {
            assert!(clean_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn specs_are_validated() {
        let spec = || DownloadSpec::jellyfin_video("s", "item", "source", "mov,mp4", "T").with_jellyfin_subtitle("item", "source", 3, "srt");
        let ok = spec().validate().unwrap();
        assert_eq!(ok.media_path, "/Videos/item/stream.mov?static=true&MediaSourceId=source");
        assert_eq!(ok.subtitles[0].path, "/Videos/item/source/Subtitles/3/0/Stream.srt");
        for id in ["", "..", "a/b", ".hidden"] {
            assert!(DownloadSpec { id: id.into(), ..spec() }.validate().is_err(), "{id}");
        }
        for name in ["", "../x", "a/b", "SUBTITLE.3.SRT"] {
            assert!(DownloadSpec { file_name: name.into(), ..spec() }.validate().is_err(), "{name}");
        }
    }
}
