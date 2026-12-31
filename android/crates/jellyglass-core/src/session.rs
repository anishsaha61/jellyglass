//! The signed-in session and where it is kept. The Android glue supplies a store that encrypts with
//! a hardware backed Android Keystore key; hosts and tests use the file store.

use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Session {
    pub server_url: String,
    pub server_name: String,
    pub user_id: String,
    pub user_name: String,
    pub token: String,
}

// The token must never end up in logcat.
impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session").field("server_url", &self.server_url).field("user_name", &self.user_name).finish_non_exhaustive()
    }
}

/// Entry names for [`SecretStore`]. Names are not secret; values are.
pub const JELLYFIN: &str = "jellyfin";
pub const RADARR: &str = "radarr";
pub const SONARR: &str = "sonarr";
pub const QBITTORRENT: &str = "qbittorrent";
pub const SEERR: &str = "seerr";

/// Stores opaque secret strings by name (lowercase ASCII letters).
pub trait SecretStore: Send + Sync {
    /// None when absent or no longer decryptable; both mean "not signed in".
    fn load(&self, name: &str) -> Option<String>;
    fn save(&self, name: &str, value: &str) -> std::result::Result<(), String>;
    fn clear(&self, name: &str);
}

pub fn load(store: &dyn SecretStore) -> Option<Session> {
    serde_json::from_str(&store.load(JELLYFIN)?).ok()
}

pub fn save(store: &dyn SecretStore, session: &Session) -> Result<()> {
    let text = serde_json::to_string(session).map_err(|e| Error::Storage(e.to_string()))?;
    store.save(JELLYFIN, &text).map_err(Error::Storage)
}

/// Plain files in a directory, readable by the owner only. For hosts and tests, not used on Android.
pub struct FileStore(pub PathBuf);

impl SecretStore for FileStore {
    fn load(&self, name: &str) -> Option<String> {
        std::fs::read_to_string(self.0.join(name)).ok()
    }

    fn save(&self, name: &str, value: &str) -> std::result::Result<(), String> {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        std::fs::create_dir_all(&self.0).and_then(|_| opts.open(self.0.join(name))).and_then(|mut f| f.write_all(value.as_bytes())).map_err(|e| e.to_string())
    }

    fn clear(&self, name: &str) {
        let _ = std::fs::remove_file(self.0.join(name));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_clear() {
        let store = FileStore(std::env::temp_dir().join(format!("jg-session-{}", std::process::id())));
        let s = Session { server_url: "https://h".into(), server_name: "Home".into(), user_id: "u".into(), user_name: "n".into(), token: "secret".into() };
        save(&store, &s).unwrap();
        assert_eq!(load(&store), Some(s.clone()));
        assert!(!format!("{s:?}").contains("secret"));
        store.save(RADARR, "key").unwrap();
        store.clear(JELLYFIN);
        assert_eq!(load(&store), None);
        assert_eq!(store.load(RADARR).as_deref(), Some("key"));
        let _ = std::fs::remove_dir_all(&store.0);
    }
}
