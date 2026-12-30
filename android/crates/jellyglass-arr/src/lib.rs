//! Sonarr (v3/v4) and Radarr (v3+) client and view-model logic for Jellyglass.
//!
//! Platform independent: no Android or UI types. Calls are blocking; run them on a worker thread.
//! See the crate README for the UI contract.

mod api;
mod client;
mod error;
pub mod format;
pub mod names;
mod parse;
pub mod releases;
mod types;
mod view;

pub use api::{seasons_for_monitor, CALENDAR_DAYS_AFTER, CALENDAR_DAYS_BEFORE};
pub use api::{MISSING_MAX_PAGES, MISSING_PAGE_SIZE};
pub use client::{
    normalize_url, ArrClient, ArrConfig, RELEASE_GRAB_TIMEOUT, RELEASE_SEARCH_TIMEOUT, TIMEOUT,
};
pub use error::{redact, ArrError, ErrorKind, Explanation};
pub use parse::{
    parse_episode, parse_movie, parse_queue_item, parse_release, parse_series, resolution_bucket,
};
pub use types::*;
pub use view::{ActionLock, ActionState, QUEUE_BADGE_POLL, QUEUE_PAGE_POLL};

/// Re-exported for [`ArrClient::with_agent`].
pub use ureq;
