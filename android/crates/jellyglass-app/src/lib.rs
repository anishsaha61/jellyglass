//! Where the UI, Jellyfin, downloads and Sonarr/Radarr meet.
//!
//! [`update`] is the only code that changes [`State`]. It is synchronous and pure: no I/O, no
//! clock, no threads. What should happen comes back as [`Effect`]s, which [`App`] carries out on
//! worker threads; answers return as [`Msg`]s. See ARCHITECTURE.md sections 2 and 3.

mod app;
mod codec;
mod error;
mod msg;
mod nav;
mod runner;
mod state;
mod update;
mod watch;

pub use app::{App, Installer, Platform, Ports, SelfUpdate};
pub use codec::OfflineItem;
pub use error::{Action, AppError, ErrorKind};
pub use msg::*;
pub use nav::{Back, Nav, Overlay, Route, Tab};
pub use state::*;
pub use update::update;
pub use watch::{judge, Thresholds};

/// The crates whose types appear in [`State`] and [`Msg`], so that users need no version of their own.
pub use {
    jellyglass_arr as arr, jellyglass_core as core, jellyglass_downloads as downloads,
    jellyglass_qbit as qbit, jellyglass_seerr as seerr, jellyglass_store as store, jellyglass_updates as updates,
};
