//! Seerr (`/api/v1`) client: what is trending, popular and upcoming, what of it is there already,
//! and requests for the rest.
//!
//! Signs in with the API key (`X-Api-Key`), which acts as Seerr's first administrator.
//! Platform independent: no Android or UI types. Calls are blocking; run them on a worker thread.

mod client;
mod types;

pub use client::{normalize_url, Client, Config, Picture, TIMEOUT, TMDB_IMAGES};
pub use types::*;

/// Re-exported for [`Client::with_agent`].
pub use ureq;
