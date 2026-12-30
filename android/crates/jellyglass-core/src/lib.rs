//! Platform independent core of Jellyglass for Android.
//!
//! Nothing in here knows about Android, JNI or the UI toolkit, so everything is unit tested on the
//! host. Blocking by design: callers run it on worker threads.

pub mod api;
pub mod details;
pub mod error;
pub mod http;
pub mod images;
pub mod models;
pub mod playback;
pub mod redact;
pub mod server_url;
pub mod session;

pub use api::{Client, DeviceInfo, ItemsQuery};
pub use error::{Error, Result};
