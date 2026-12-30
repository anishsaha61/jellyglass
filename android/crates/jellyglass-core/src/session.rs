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

/// Stores one opaque secret string.
pub trait SecretStore: Send + Sync {
    fn load(&self) -> Option<String>;
    fn save(&self, value: &str) -> std::result::Result<(), String>;
    fn clear(&self);
}

pub fn load(store: &dyn SecretStore) -> Option<Session> {
    serde_json::from_str(&store.load()?).ok()
}

pub fn save(store: &dyn SecretStore, session: &Session) -> Result<()> {
    let text = serde_json::to_string(session).map_err(|e| Error::Storage(e.to_string()))?;
    store.save(&text).map_err(Error::Storage)
}

/// Plain file, readable by the owner only. For hosts and tests, not used on Android.
pub struct FileStore(pub PathBuf);

impl SecretStore for FileStore {
    fn load(&self) -> Option<String> {
        std::fs::read_to_string(&self.0).ok()
    }

    fn save(&self, value: &str) -> std::result::Result<(), String> {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        opts.open(&self.0).and_then(|mut f| f.write_all(value.as_bytes())).map_err(|e| e.to_string())
    }

    fn clear(&self) {
        let _ = std::fs::remove_file(&self.0);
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
        store.clear();
        assert_eq!(load(&store), None);
    }
}
