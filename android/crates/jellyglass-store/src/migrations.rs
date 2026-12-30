//! Numbered schema steps. `PRAGMA user_version` holds how many have run.
//!
//! Never edit a released step, only append: phones have databases made by every older version.

use rusqlite::Connection;

pub(crate) const STEPS: &[&str] = &[
    // 1
    "CREATE TABLE page_cache(
        server_id  TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        key        TEXT NOT NULL,
        json       TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, user_id, key)
     ) WITHOUT ROWID;
     -- AUTOINCREMENT: an id must never be reused, see Store::outbox_delete.
     CREATE TABLE outbox(
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id      TEXT NOT NULL,
        user_id        TEXT NOT NULL,
        item_id        TEXT NOT NULL,
        position_ticks INTEGER NOT NULL,
        played         INTEGER,
        occurred_at    INTEGER NOT NULL,
        attempts       INTEGER NOT NULL DEFAULT 0,
        UNIQUE (server_id, user_id, item_id)
     );
     CREATE TABLE playback_session(
        id              TEXT PRIMARY KEY,
        item_id         TEXT NOT NULL,
        source_id       TEXT NOT NULL,
        play_session_id TEXT NOT NULL,
        local           INTEGER NOT NULL,
        position_ms     INTEGER NOT NULL,
        audio_index     INTEGER,
        subtitle_index  INTEGER,
        updated_at      INTEGER NOT NULL
     ) WITHOUT ROWID;
     CREATE TABLE setting(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;",
];

pub(crate) enum MigrateError {
    /// Made by a newer app version.
    TooNew(i64),
    Sql(rusqlite::Error),
}

impl From<rusqlite::Error> for MigrateError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Sql(e)
    }
}

pub(crate) fn run(conn: &mut Connection, steps: &[&str]) -> Result<(), MigrateError> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    let done = usize::try_from(version)
        .ok()
        .filter(|v| *v <= steps.len())
        .ok_or(MigrateError::TooNew(version))?;
    for (i, sql) in steps.iter().enumerate().skip(done) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
    }
    Ok(())
}
