//! New versions of the app itself: which release is newer, getting its APK, and whether that APK may
//! be installed. Knows nothing about Android; blocking, for worker threads.
//!
//! What a release looks like is decided by `ci/release.sh`: tag `android-vX.Y.Z`, not a prerelease,
//! files `jellyglass.apk` and `jellyglass.apk.sha256`, and "(build N)", the versionCode, in its text.

mod client;
mod error;
mod package;
mod release;

pub use client::{Client, Source, REPOSITORY};
pub use error::{Error, ErrorKind};
pub use package::{judge, unavailable, Package, Refusal, Unavailable, APP_ID};
pub use release::{newest, Release};
