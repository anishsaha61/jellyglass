//! qBittorrent's WebUI API v2, for managing the torrents of a media server.
//!
//! Follows the source of qBittorrent 4.1.9, 4.6.7, 5.0.4, 5.1.4 and 5.3.2, which differ:
//!
//! | | up to 4.6 | 5.0, 5.1 | 5.2 and newer |
//! |---|---|---|---|
//! | Login | 200 `Ok.` or `Fails.` | same | 204 or 401 |
//! | Cookie | `SID`, or a configured name | same | `QBT_SID_<port>` |
//! | Commands | `pause`, `resume` | `stop`, `start` | same |
//! | States | `pausedDL`, `pausedUP` | `stoppedDL`, `stoppedUP` | same |
//! | `torrents/add` | 200 `Ok.` or `Fails.` | same | 200 or 202 with JSON, or 409 |
//!
//! In all of them 403 means "no session" (or "banned" as the answer to a login), and 401 on
//! anything but a login means that the Host, Origin or Referer header was not accepted. Requests
//! without Origin and Referer pass, so none are sent: behind a proxy they could only be wrong.
//!
//! Platform independent and blocking; call it from a worker thread.

mod client;
mod error;
mod types;

pub use client::{is_link, normalize_url, Client, Config, Session};
pub use error::{Error, ErrorKind};
pub use types::*;
