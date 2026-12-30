//! Resumable, multi-connection offline downloads for Jellyfin media. See the README for the integration contract.

mod engine;
mod error;
pub mod http;
mod model;
mod store;
mod worker;

pub use engine::DownloadEngine;
pub use error::{Error, ErrorKind, Result};
pub use model::{
    AuthStyle, Blocked, Config, DownloadSpec, Event, FreeSpaceFn, Phase, RecoveryIssue, ServerConfig, Snapshot, Status,
    SubtitleSnapshot, SubtitleSpec, SubtitleStatus,
};
