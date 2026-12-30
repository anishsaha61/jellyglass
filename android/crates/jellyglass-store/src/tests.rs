use super::*;

fn progress(item: &str, ticks: i64, played: Option<bool>, at: i64) -> Progress {
    Progress {
        server_id: "s".into(),
        user_id: "u".into(),
        item_id: item.into(),
        position_ticks: ticks,
        played,
        occurred_at: at,
    }
}

fn session(id: &str, at: i64) -> PlaybackSession {
    PlaybackSession {
        id: id.into(),
        item_id: "i".into(),
        source_id: "src".into(),
        play_session_id: "ps".into(),
        local: true,
        position_ms: 1234,
        audio_index: Some(1),
        subtitle_index: None,
        updated_at: at,
    }
}

#[test]
fn pages_are_separate_per_server_and_user() {
    let s = Store::open_in_memory().unwrap();
    s.put_page("s", "u", "home", "old", 1).unwrap();
    s.put_page("s", "u", "home", "new", 2).unwrap();
    s.put_page("s", "other", "home", "theirs", 3).unwrap();
    assert_eq!(
        s.page("s", "u", "home").unwrap(),
        Some(CachedPage {
            json: "new".into(),
            fetched_at: 2
        })
    );
    assert_eq!(s.page("s2", "u", "home").unwrap(), None);
}

#[test]
fn trimming_keeps_the_newest_pages() {
    let s = Store::open_in_memory().unwrap();
    for n in 0..10 {
        s.put_page("s", "u", &format!("p{n}"), "{}", n).unwrap();
    }
    assert_eq!(s.trim_pages(3).unwrap(), 7);
    assert!(s.page("s", "u", "p6").unwrap().is_none() && s.page("s", "u", "p7").unwrap().is_some());
}

#[test]
fn newest_progress_wins_whatever_the_order() {
    let mut s = Store::open_in_memory().unwrap();
    assert!(s.put_progress(&progress("a", 10, None, 100)).unwrap());
    assert!(s.put_progress(&progress("a", 20, None, 200)).unwrap());
    assert!(!s.put_progress(&progress("a", 15, Some(true), 150)).unwrap());
    let rows = s.outbox("s", "u").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].progress, progress("a", 20, None, 200));
    assert!(
        s.put_progress(&progress("a", 21, None, 200)).unwrap(),
        "same millisecond: the later write wins"
    );
}

#[test]
fn undecided_progress_keeps_an_earlier_watched_decision() {
    let mut s = Store::open_in_memory().unwrap();
    s.put_progress(&progress("a", 0, Some(true), 1)).unwrap();
    s.put_progress(&progress("a", 50, None, 2)).unwrap();
    assert_eq!(
        s.outbox("s", "u").unwrap()[0].progress,
        progress("a", 50, Some(true), 2)
    );
    s.put_progress(&progress("a", 0, Some(false), 3)).unwrap();
    assert_eq!(s.outbox("s", "u").unwrap()[0].progress.played, Some(false));
}

#[test]
fn progress_written_during_a_sync_is_not_deleted_by_it() {
    let mut s = Store::open_in_memory().unwrap();
    s.put_progress(&progress("a", 10, None, 1)).unwrap();
    let sending = s.outbox("s", "u").unwrap()[0].id;
    s.put_progress(&progress("a", 20, None, 2)).unwrap();
    assert!(!s.outbox_delete(sending).unwrap());
    let rest = s.outbox("s", "u").unwrap();
    assert_eq!(rest[0].progress.position_ticks, 20);
    assert!(s.outbox_delete(rest[0].id).unwrap());
    s.put_progress(&progress("a", 30, None, 3)).unwrap();
    assert!(
        s.outbox("s", "u").unwrap()[0].id > rest[0].id,
        "ids are never reused"
    );
}

#[test]
fn outbox_is_ordered_counts_attempts_and_is_per_user() {
    let mut s = Store::open_in_memory().unwrap();
    s.put_progress(&progress("b", 1, None, 2)).unwrap();
    s.put_progress(&progress("a", 1, None, 1)).unwrap();
    s.put_progress(&Progress {
        user_id: "other".into(),
        ..progress("c", 1, None, 0)
    })
    .unwrap();
    let id = s.outbox("s", "u").unwrap()[0].id;
    s.outbox_failed(id).unwrap();
    let rows = s.outbox("s", "u").unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.progress.item_id.as_str(), r.attempts))
            .collect::<Vec<_>>(),
        [("a", 1), ("b", 0)]
    );
}

#[test]
fn finishing_a_playback_moves_it_to_the_outbox() {
    let mut s = Store::open_in_memory().unwrap();
    s.put_playback(&session("p2", 2)).unwrap();
    s.put_playback(&session("p1", 1)).unwrap();
    assert_eq!(s.playback("p1").unwrap(), Some(session("p1", 1)));
    assert_eq!(
        s.playbacks()
            .unwrap()
            .iter()
            .map(|p| p.id.as_str())
            .collect::<Vec<_>>(),
        ["p1", "p2"]
    );
    s.finish_playback("p1", Some(&progress("i", 5, None, 1)))
        .unwrap();
    s.finish_playback("p2", None).unwrap();
    assert!(s.playbacks().unwrap().is_empty());
    assert_eq!(s.outbox("s", "u").unwrap().len(), 1);
}

#[test]
fn a_failed_finish_keeps_the_session() {
    let mut s = Store::open_in_memory().unwrap();
    s.put_playback(&session("p", 1)).unwrap();
    s.conn
        .execute_batch(
            "CREATE TRIGGER t BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'no'); END;",
        )
        .unwrap();
    assert!(s
        .finish_playback("p", Some(&progress("i", 5, None, 1)))
        .is_err());
    assert!(s.playback("p").unwrap().is_some());
    let sync: i64 = s
        .conn
        .query_row("PRAGMA synchronous", [], |r| r.get(0))
        .unwrap();
    assert_eq!(sync, 1, "back to NORMAL after an error");
}

#[test]
fn sign_out_keeps_unsynced_progress_and_settings() {
    let mut s = Store::open_in_memory().unwrap();
    s.put_page("s", "u", "home", "{}", 1).unwrap();
    s.put_page("s", "other", "home", "{}", 1).unwrap();
    s.put_playback(&session("p", 1)).unwrap();
    s.put_progress(&progress("a", 1, None, 1)).unwrap();
    s.put_setting("k", "v").unwrap();
    s.sign_out("s", "u").unwrap();
    assert!(
        s.page("s", "u", "home").unwrap().is_none()
            && s.page("s", "other", "home").unwrap().is_some()
    );
    assert!(s.playbacks().unwrap().is_empty());
    assert_eq!(s.outbox("s", "u").unwrap().len(), 1);
    assert_eq!(s.setting("k").unwrap().as_deref(), Some("v"));
    s.delete_setting("k").unwrap();
    assert_eq!(s.setting("k").unwrap(), None);
}

#[test]
fn data_survives_reopening_and_the_journal_is_wal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("jellyglass.db");
    let (mut s, reset) = Store::open(&path).unwrap();
    assert_eq!(reset, None);
    let mode: String = s
        .conn
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
    s.put_progress(&progress("a", 1, Some(false), 1)).unwrap();
    drop(s);
    let (s, reset) = Store::open(&path).unwrap();
    assert_eq!(reset, None);
    assert_eq!(
        s.outbox("s", "u").unwrap()[0].progress,
        progress("a", 1, Some(false), 1)
    );
}

/// Covers every schema version ever released, without a fixture per version: the steps are frozen.
#[test]
fn migrates_from_every_older_version() {
    for old in 0..=migrations::STEPS.len() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db");
        drop(Store::open_with(&path, &migrations::STEPS[..old]).unwrap());
        let (s, reset) = Store::open(&path).unwrap();
        assert_eq!(reset, None, "from {old}");
        let v: i64 = s
            .conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v as usize, migrations::STEPS.len());
        s.put_page("s", "u", "k", "{}", 1).unwrap();
        s.put_playback(&session("p", 1)).unwrap();
        assert!(s.outbox("s", "u").unwrap().is_empty());
    }
}

#[test]
fn a_failing_migration_rolls_back_keeps_the_old_file_and_starts_fresh() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db");
    let (s, _) = Store::open(&path).unwrap();
    s.put_setting("k", "v").unwrap();
    drop(s);
    // Fails on the old file only: there the table has a row.
    let bad = "CREATE TABLE half(x); CREATE TABLE t(v TEXT CHECK (v <> 'v')); INSERT INTO t SELECT value FROM setting;";
    let steps = [migrations::STEPS, &[bad]].concat();
    let (s, reset) = Store::open_with(&path, &steps).unwrap();
    assert_eq!(s.setting("k").unwrap(), None);
    let kept = Connection::open(reset.unwrap().kept_as).unwrap();
    assert_eq!(
        kept.query_row("SELECT value FROM setting", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "v"
    );
    assert!(
        kept.prepare("SELECT * FROM half").is_err(),
        "the step ran in one transaction"
    );
}

#[test]
fn damaged_and_newer_files_are_kept_aside() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db");
    std::fs::write(&path, vec![7u8; 8192]).unwrap();
    let first = Store::open(&path).unwrap().1.unwrap();
    Connection::open(&path)
        .unwrap()
        .pragma_update(None, "user_version", 999)
        .unwrap();
    let second = Store::open(&path).unwrap().1.unwrap();
    assert!(second.reason.contains("999"));
    assert_ne!(first.kept_as, second.kept_as);
    assert!(first.kept_as.exists() && second.kept_as.exists());
}

#[test]
fn an_unreachable_file_is_an_error_not_a_reset() {
    let dir = tempfile::tempdir().unwrap();
    assert!(Store::open(&dir.path().join("missing").join("db")).is_err());
}
