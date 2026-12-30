//! Everything Jellyglass keeps in SQLite: cached pages, the progress outbox, playback sessions and
//! settings (ARCHITECTURE.md section 6).
//!
//! No secrets and no download status belong in here. [`Store`] is `Send` but not `Sync`: one thread
//! owns it. Times are Unix milliseconds and come from the caller; this crate has no clock.

mod migrations;

use migrations::MigrateError;
use rusqlite::{params, Connection, ErrorCode, OptionalExtension, Row};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("the phone's storage is full")]
    Full,
    #[error("database error: {0}")]
    Database(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        match e.sqlite_error_code() {
            Some(ErrorCode::DiskFull) => Error::Full,
            _ => Error::Database(e.to_string()),
        }
    }
}

/// The old database could not be used, so an empty one was started. Tell the user: watch progress
/// that was not synced yet is lost. Downloads are not affected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reset {
    pub reason: String,
    /// Where the old file is now.
    pub kept_as: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedPage {
    pub json: String,
    pub fetched_at: i64,
}

/// Watch state of one item that the server has not been told yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Progress {
    pub server_id: String,
    pub user_id: String,
    pub item_id: String,
    pub position_ticks: i64,
    /// `None`: this play did not decide it, leave the server's flag alone.
    pub played: Option<bool>,
    pub occurred_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxRow {
    /// Changes whenever the row's content does.
    pub id: i64,
    pub attempts: u32,
    pub progress: Progress,
}

/// One playback, saved before the player opens so that it survives a process kill.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaybackSession {
    pub id: String,
    pub item_id: String,
    pub source_id: String,
    pub play_session_id: String,
    /// Plays a downloaded file.
    pub local: bool,
    pub position_ms: i64,
    pub audio_index: Option<i32>,
    pub subtitle_index: Option<i32>,
    pub updated_at: i64,
}

pub struct Store {
    conn: Connection,
}

impl Store {
    /// Open or create the database. A file that is damaged, was made by a newer app version or
    /// fails to migrate is renamed and replaced by an empty one, reported as [`Reset`]. Conditions
    /// that may pass (full disk, locked file) are errors and leave the file alone.
    pub fn open(path: &Path) -> Result<(Self, Option<Reset>)> {
        Self::open_with(path, migrations::STEPS)
    }

    fn open_with(path: &Path, steps: &[&str]) -> Result<(Self, Option<Reset>)> {
        let reason = match Self::try_open(path, steps) {
            Ok(store) => return Ok((store, None)),
            Err(MigrateError::TooNew(v)) => format!("made by a newer app version (schema {v})"),
            Err(MigrateError::Sql(e)) if is_transient(&e) => return Err(e.into()),
            Err(MigrateError::Sql(e)) => e.to_string(),
        };
        log::error!("database unusable, starting a new one: {reason}");
        let kept_as = move_aside(path).map_err(|e| Error::Database(e.to_string()))?;
        match Self::try_open(path, steps) {
            Ok(store) => Ok((store, Some(Reset { reason, kept_as }))),
            Err(MigrateError::Sql(e)) => Err(e.into()),
            Err(MigrateError::TooNew(v)) => {
                Err(Error::Database(format!("schema {v} in a new file")))
            }
        }
    }

    pub fn open_in_memory() -> Result<Self> {
        match Self::prepare(Connection::open_in_memory()?, migrations::STEPS) {
            Ok(store) => Ok(store),
            Err(MigrateError::Sql(e)) => Err(e.into()),
            Err(MigrateError::TooNew(v)) => {
                Err(Error::Database(format!("schema {v} in a new file")))
            }
        }
    }

    fn try_open(path: &Path, steps: &[&str]) -> std::result::Result<Self, MigrateError> {
        Self::prepare(Connection::open(path)?, steps)
    }

    fn prepare(mut conn: Connection, steps: &[&str]) -> std::result::Result<Self, MigrateError> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        // Answers with the resulting mode ("memory" for in-memory databases), so it is a query.
        conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        migrations::run(&mut conn, steps)?;
        Ok(Self { conn })
    }

    // ---- cached pages ---------------------------------------------------------------------------

    pub fn page(&self, server_id: &str, user_id: &str, key: &str) -> Result<Option<CachedPage>> {
        Ok(self
            .conn
            .prepare_cached("SELECT json, fetched_at FROM page_cache WHERE server_id = ?1 AND user_id = ?2 AND key = ?3")?
            .query_row([server_id, user_id, key], |r| Ok(CachedPage { json: r.get(0)?, fetched_at: r.get(1)? }))
            .optional()?)
    }

    pub fn put_page(
        &self,
        server_id: &str,
        user_id: &str,
        key: &str,
        json: &str,
        fetched_at: i64,
    ) -> Result<()> {
        self.conn
            .prepare_cached("INSERT OR REPLACE INTO page_cache(server_id, user_id, key, json, fetched_at) VALUES (?1, ?2, ?3, ?4, ?5)")?
            .execute(params![server_id, user_id, key, json, fetched_at])?;
        Ok(())
    }

    /// Drop all but the `keep` most recently fetched pages. Returns how many went.
    pub fn trim_pages(&self, keep: u32) -> Result<usize> {
        Ok(self.conn.execute(
            "DELETE FROM page_cache WHERE (server_id, user_id, key) NOT IN
                (SELECT server_id, user_id, key FROM page_cache ORDER BY fetched_at DESC LIMIT ?1)",
            [keep],
        )?)
    }

    /// Sign-out: removes the user's cached pages and all playback sessions. The outbox stays, so
    /// that unsynced progress reaches the server when the same user signs in again.
    pub fn sign_out(&mut self, server_id: &str, user_id: &str) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM page_cache WHERE server_id = ?1 AND user_id = ?2",
            [server_id, user_id],
        )?;
        tx.execute("DELETE FROM playback_session", [])?;
        Ok(tx.commit()?)
    }

    // ---- outbox ---------------------------------------------------------------------------------

    /// Queue progress, one row per item, newest wins. A newer entry without a `played` decision
    /// keeps the one already queued ("marked watched, then started again" stays watched).
    /// Returns false if the queued row is newer. On disk (fsync) when this returns.
    pub fn put_progress(&mut self, p: &Progress) -> Result<bool> {
        self.durable(|tx| insert_progress(tx, p))
    }

    /// The end of a playback: forget the session and queue its progress, both or neither.
    pub fn finish_playback(&mut self, session_id: &str, progress: Option<&Progress>) -> Result<()> {
        self.durable(|tx| {
            if let Some(p) = progress {
                insert_progress(tx, p)?;
            }
            tx.execute("DELETE FROM playback_session WHERE id = ?1", [session_id])
                .map(|_| ())
        })
    }

    /// Oldest first.
    pub fn outbox(&self, server_id: &str, user_id: &str) -> Result<Vec<OutboxRow>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, attempts, server_id, user_id, item_id, position_ticks, played, occurred_at
             FROM outbox WHERE server_id = ?1 AND user_id = ?2 ORDER BY occurred_at, id",
        )?;
        let rows = stmt.query_map([server_id, user_id], outbox_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Remove a row the server has (or does not want). If newer progress replaced it while the
    /// request was running, the id no longer exists, the newer row stays, and this returns false.
    pub fn outbox_delete(&self, id: i64) -> Result<bool> {
        Ok(self
            .conn
            .execute("DELETE FROM outbox WHERE id = ?1", [id])?
            > 0)
    }

    pub fn outbox_failed(&self, id: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE outbox SET attempts = attempts + 1 WHERE id = ?1",
            [id],
        )?;
        Ok(())
    }

    /// Run in a transaction that is synced to disk on commit. In WAL mode `NORMAL` would lose the
    /// latest commits in a power cut.
    fn durable<T>(&mut self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T> {
        self.conn.pragma_update(None, "synchronous", "FULL")?;
        let result = (|| {
            let tx = self.conn.transaction()?;
            let out = f(&tx)?;
            tx.commit()?;
            Ok(out)
        })();
        self.conn.pragma_update(None, "synchronous", "NORMAL")?;
        result
    }

    // ---- playback sessions ----------------------------------------------------------------------

    pub fn put_playback(&self, s: &PlaybackSession) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO playback_session
                (id, item_id, source_id, play_session_id, local, position_ms, audio_index, subtitle_index, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![s.id, s.item_id, s.source_id, s.play_session_id, s.local, s.position_ms, s.audio_index, s.subtitle_index, s.updated_at],
        )?;
        Ok(())
    }

    pub fn playback(&self, id: &str) -> Result<Option<PlaybackSession>> {
        Ok(self
            .conn
            .query_row(
                &format!("{SELECT_PLAYBACK} WHERE id = ?1"),
                [id],
                playback_row,
            )
            .optional()?)
    }

    /// Oldest first. At startup these are the playbacks a process kill cut short.
    pub fn playbacks(&self) -> Result<Vec<PlaybackSession>> {
        let mut stmt = self
            .conn
            .prepare(&format!("{SELECT_PLAYBACK} ORDER BY updated_at, id"))?;
        let rows = stmt.query_map([], playback_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    // ---- settings -------------------------------------------------------------------------------

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM setting WHERE key = ?1", [key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn put_setting(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO setting(key, value) VALUES (?1, ?2)",
            [key, value],
        )?;
        Ok(())
    }

    pub fn delete_setting(&self, key: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM setting WHERE key = ?1", [key])?;
        Ok(())
    }
}

const SELECT_PLAYBACK: &str = "SELECT id, item_id, source_id, play_session_id, local, position_ms, audio_index, subtitle_index, updated_at FROM playback_session";

fn playback_row(r: &Row) -> rusqlite::Result<PlaybackSession> {
    Ok(PlaybackSession {
        id: r.get(0)?,
        item_id: r.get(1)?,
        source_id: r.get(2)?,
        play_session_id: r.get(3)?,
        local: r.get(4)?,
        position_ms: r.get(5)?,
        audio_index: r.get(6)?,
        subtitle_index: r.get(7)?,
        updated_at: r.get(8)?,
    })
}

fn outbox_row(r: &Row) -> rusqlite::Result<OutboxRow> {
    Ok(OutboxRow {
        id: r.get(0)?,
        attempts: r.get(1)?,
        progress: Progress {
            server_id: r.get(2)?,
            user_id: r.get(3)?,
            item_id: r.get(4)?,
            position_ticks: r.get(5)?,
            played: r.get(6)?,
            occurred_at: r.get(7)?,
        },
    })
}

fn insert_progress(tx: &Connection, p: &Progress) -> rusqlite::Result<bool> {
    let key = [&p.server_id, &p.user_id, &p.item_id];
    let old: Option<(Option<bool>, i64)> = tx
        .query_row("SELECT played, occurred_at FROM outbox WHERE server_id = ?1 AND user_id = ?2 AND item_id = ?3", key, |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    if old.is_some_and(|(_, at)| at > p.occurred_at) {
        return Ok(false);
    }
    let played = p.played.or(old.and_then(|(played, _)| played));
    // Delete and insert, not update: the new id is what protects this row from outbox_delete.
    tx.execute(
        "DELETE FROM outbox WHERE server_id = ?1 AND user_id = ?2 AND item_id = ?3",
        key,
    )?;
    tx.execute(
        "INSERT INTO outbox(server_id, user_id, item_id, position_ticks, played, occurred_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![p.server_id, p.user_id, p.item_id, p.position_ticks, played, p.occurred_at],
    )?;
    Ok(true)
}

/// Not the file's fault: keep it and try again later.
fn is_transient(e: &rusqlite::Error) -> bool {
    use ErrorCode::*;
    matches!(
        e.sqlite_error_code(),
        Some(
            DiskFull
                | DatabaseBusy
                | DatabaseLocked
                | CannotOpen
                | PermissionDenied
                | ReadOnly
                | OutOfMemory
                | SystemIoFailure
        )
    )
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn move_aside(path: &Path) -> std::io::Result<PathBuf> {
    let target = (1..)
        .map(|n| sibling(path, &format!(".broken-{n}")))
        .find(|p| !p.exists())
        .expect("unbounded range");
    std::fs::rename(path, &target)?;
    // A leftover WAL would be replayed into the new database.
    for suffix in ["-wal", "-shm"] {
        match std::fs::rename(sibling(path, suffix), sibling(&target, suffix)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(target)
}

#[cfg(test)]
mod tests;
