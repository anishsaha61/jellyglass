mod common;

use std::{
    fs,
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::Receiver,
    },
    thread::sleep,
    time::Duration,
};

use common::*;
use jellyglass_downloads::{
    AuthStyle, Blocked, Config, DownloadEngine, DownloadSpec, ErrorKind, Event, ServerConfig, Status, SubtitleStatus,
};
use tempfile::tempdir;

const MB: usize = 1 << 20;

fn slow(server: &TestServer) {
    server.set(|b| b.throttle = Duration::from_millis(5));
}

fn most_connections(events: &Receiver<Event>) -> usize {
    let connections = events.try_iter().map(|e| if let Event::Progress { job } = e { job.connections } else { 0 });
    connections.max().unwrap()
}

fn full_speed(server: &TestServer) {
    server.set(|b| b.throttle = Duration::ZERO);
}

/// Starts a slow download and pauses it part way. Returns the bytes saved.
fn pause_midway(engine: &DownloadEngine, server: &TestServer, id: &str) -> u64 {
    slow(server);
    engine.enqueue(spec(id)).unwrap();
    wait_until("some progress", || engine.snapshot(id).unwrap().downloaded > MB as u64);
    engine.pause(id).unwrap();
    wait_until("worker stopped", || engine.is_idle());
    full_speed(server);
    let s = engine.snapshot(id).unwrap();
    assert_eq!(s.status, Status::Paused);
    s.downloaded
}

#[test]
fn downloads_in_parallel_and_reports_progress() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(6 * MB + 12_345));
    slow(&server);
    let engine = connect(dir.path(), &server);
    let events = engine.subscribe();
    engine.enqueue(spec("a").with_jellyfin_subtitle("item", "source", 3, "srt")).unwrap();
    let s = assert_complete(&engine, "a", &server);
    assert!(matches!(s.subtitles[0].status, SubtitleStatus::Done));
    assert!(fs::read_to_string(&s.subtitles[0].path).unwrap().contains("Hello"));
    assert!(server.shared.max_open.load(Ordering::SeqCst) >= 4);
    assert!(!dir.path().join("a/media.part").exists());

    wait_until("idle", || engine.is_idle());
    let events: Vec<Event> = events.try_iter().collect();
    assert!(events.iter().any(|e| matches!(e, Event::Progress { job } if job.bytes_per_second > 0 && job.eta_seconds.is_some() && job.connections > 0)));
    assert!(matches!(events.last(), Some(Event::Idle)));
    serde_json::to_string(&events).unwrap();
}

#[test]
fn connection_count_is_limited_to_1_to_8() {
    for (asked, expected) in [(0, 1), (8, 8), (50, 8)] {
        let (dir, server) = (tempdir().unwrap(), TestServer::start(4 * MB));
        slow(&server);
        let engine = open(Config { segments: asked, ..config(dir.path()) });
        engine.set_server(server.config());
        let events = engine.subscribe();
        engine.enqueue(spec("a")).unwrap();
        assert_complete(&engine, "a", &server);
        assert_eq!(most_connections(&events), expected);
    }
}

#[test]
fn pause_and_resume_downloads_only_the_rest() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    let saved = pause_midway(&engine, &server, "a");
    let before = server.settled();
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
    assert_eq!(server.sent() - before, 8 * MB as u64 - saved + 1); // + the probe
}

/// The web version lost all saved segments when paused while a resume was still being set up.
#[test]
fn pausing_during_resume_setup_keeps_everything() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    let saved = pause_midway(&engine, &server, "a");
    let progress = dir.path().join("a/progress.json");
    let claims = fs::read(&progress).unwrap();

    // Paused while the first request of the resume is still unanswered.
    server.set(|b| b.delay = Duration::from_millis(100));
    for wait in [0, 1, 5, 20, 60, 90] {
        engine.resume("a").unwrap();
        sleep(Duration::from_millis(wait));
        engine.pause("a").unwrap();
        wait_until("worker stopped", || engine.is_idle());
        assert_eq!(engine.snapshot("a").unwrap().downloaded, saved);
        assert_eq!(fs::read(&progress).unwrap(), claims);
    }
    // Every other moment of the setup, including resume before the previous worker has gone.
    server.set(|b| b.delay = Duration::ZERO);
    slow(&server);
    let mut last = saved;
    for i in 0..150 {
        engine.resume("a").unwrap();
        sleep(Duration::from_micros(i * 60));
        engine.pause("a").unwrap();
        if i % 3 == 0 {
            wait_until("worker stopped", || engine.is_idle());
        }
        let now = engine.snapshot("a").unwrap().downloaded;
        assert!(now >= last, "lost data: {last} -> {now}");
        last = now;
    }
    full_speed(&server);
    wait_until("worker stopped", || engine.is_idle());
    let (last, before) = (engine.snapshot("a").unwrap().downloaded, server.settled());
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
    assert_eq!(server.sent() - before, 8 * MB as u64 - last + 1);
}

#[test]
fn failing_to_resume_keeps_everything() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    let saved = pause_midway(&engine, &server, "a");
    for (status, kind) in [(404, ErrorKind::NotFound), (401, ErrorKind::Auth), (503, ErrorKind::Server), (418, ErrorKind::BadResponse)] {
        server.set(|b| b.status = Some(status));
        engine.resume("a").unwrap();
        assert_eq!(wait_error(&engine, "a"), kind);
        assert_eq!(engine.snapshot("a").unwrap().downloaded, saved);
    }
    server.set(|b| (b.status, b.content_type) = (None, "text/html; charset=utf-8".into()));
    engine.resume("a").unwrap();
    assert_eq!(wait_error(&engine, "a"), ErrorKind::BadResponse);
    server.set(|b| b.content_type = "video/mp4".into());
    let before = server.settled();
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
    assert_eq!(server.sent() - before, 8 * MB as u64 - saved + 1);
}

#[test]
fn survives_dropped_and_stalled_connections() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(3 * MB));
    server.set(|b| (b.drop_after, b.fail_next) = (Some(100_000), 3));
    let engine = connect(dir.path(), &server);
    engine.enqueue(spec("a")).unwrap();
    assert_complete(&engine, "a", &server);

    server.set(|b| (b.drop_after, b.stall_after) = (None, Some(200_000)));
    engine.enqueue(spec("b")).unwrap();
    assert_complete(&engine, "b", &server);
}

#[test]
fn network_loss_fails_eventually_and_recovers_on_notification() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(4 * MB));
    slow(&server);
    let engine = connect(dir.path(), &server);
    engine.enqueue(spec("a")).unwrap();
    wait_until("some progress", || engine.snapshot("a").unwrap().downloaded > MB as u64);
    let port: u16 = server.url.rsplit(':').next().unwrap().parse().unwrap();
    let body = server.body();
    drop(server);
    assert_eq!(wait_error(&engine, "a"), ErrorKind::Network);
    let saved = engine.snapshot("a").unwrap().downloaded;
    assert!(saved > MB as u64);

    // The server has moved, as after a DHCP change.
    let server = TestServer::start(4 * MB);
    assert_eq!(body, server.body());
    assert_ne!(server.url, format!("http://localhost:{port}"));
    engine.set_server(server.config());
    assert_complete(&engine, "a", &server);
    assert_eq!(server.sent(), 4 * MB as u64 - saved + 1);
}

#[test]
fn notification_cuts_the_backoff_short() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(MB));
    server.set(|b| b.status = Some(503));
    let hour = Duration::from_secs(3600);
    let engine = open(Config { retry_base: hour, retry_max: hour, ..config(dir.path()) });
    engine.set_server(server.config());
    engine.enqueue(spec("a")).unwrap();
    wait_until("retrying", || engine.snapshot("a").unwrap().retrying);
    assert_eq!(engine.snapshot("a").unwrap().error.unwrap().kind, ErrorKind::Server);
    server.set(|b| b.status = None);
    engine.notify_network_available();
    assert_complete(&engine, "a", &server);
}

#[test]
fn falls_back_to_one_connection_without_ranges() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(4 * MB + 7));
    server.set(|b| b.ranges = false);
    let engine = connect(dir.path(), &server);
    let events = engine.subscribe();
    let saved = pause_midway(&engine, &server, "a");
    assert_eq!(most_connections(&events), 1);
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
    assert!(saved > 0);
}

#[test]
fn losing_range_support_half_way_keeps_saved_bytes() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    let saved = pause_midway(&engine, &server, "a");
    slow(&server);
    server.set(|b| b.ranges = false);
    engine.resume("a").unwrap();
    // It re-reads the saved part, but the count never goes back.
    while engine.snapshot("a").unwrap().status != Status::Completed {
        assert!(engine.snapshot("a").unwrap().downloaded >= saved);
        sleep(Duration::from_millis(5));
    }
    assert_complete(&engine, "a", &server);

    // The same while connections are running.
    server.set(|b| b.ranges = true);
    engine.enqueue(spec("b")).unwrap();
    wait_until("some progress", || engine.snapshot("b").unwrap().downloaded > MB as u64);
    server.set(|b| b.ranges = false);
    full_speed(&server);
    assert_complete(&engine, "b", &server);
}

#[test]
fn unknown_size_restarts_but_completes() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(3 * MB));
    server.set(|b| (b.ranges, b.content_length, b.drop_after) = (false, false, Some(MB)));
    let engine = connect(dir.path(), &server);
    engine.enqueue(spec("a")).unwrap();
    assert_eq!(wait_error(&engine, "a"), ErrorKind::Network);
    server.set(|b| b.drop_after = None);
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);

    engine.enqueue(DownloadSpec { expected_size: Some(5), ..spec("b") }).unwrap();
    assert_eq!(wait_error(&engine, "b"), ErrorKind::SizeMismatch);
}

#[test]
fn a_changed_file_is_never_mixed_with_the_old_one() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    let saved = pause_midway(&engine, &server, "a");
    let same_size: Vec<u8> = server.body().iter().map(|b| !b).collect();
    server.set(|b| (b.body, b.last_modified) = (Arc::new(same_size), "Tue, 02 Dec 2025 10:00:00 GMT".into()));
    engine.resume("a").unwrap();
    assert_eq!(wait_error(&engine, "a"), ErrorKind::RemoteChanged);
    assert_eq!(engine.snapshot("a").unwrap().downloaded, saved);
    engine.restart("a").unwrap();
    assert_complete(&engine, "a", &server);
}

#[test]
fn queue_respects_priority_then_order() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(MB));
    let engine = open(config(dir.path()));
    for (id, priority) in [("low", -1), ("first", 0), ("second", 0), ("raised", 0)] {
        let s = engine.enqueue(DownloadSpec { priority, media_path: format!("/{id}"), ..spec(id) }).unwrap();
        assert_eq!((s.status, s.blocked), (Status::Queued, Some(Blocked::NoServer)));
    }
    assert_eq!(engine.enqueue(spec("LOW")).unwrap_err().kind, ErrorKind::AlreadyExists);
    engine.set_priority("raised", 5).unwrap();
    engine.set_server(server.config());
    wait_status(&engine, "low", Status::Completed);
    let mut order: Vec<String> = server.log().requests.iter().map(|r| r.0.clone()).collect();
    order.dedup();
    assert_eq!(order, ["/raised", "/first", "/second", "/low"]);
}

#[test]
fn disabling_the_engine_is_not_a_pause() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(4 * MB));
    slow(&server);
    let engine = connect(dir.path(), &server);
    engine.set_limits(2, 2);
    for id in ["a", "b", "c"] {
        engine.enqueue(spec(id)).unwrap();
    }
    engine.pause("c").unwrap();
    wait_until("both running", || ["a", "b"].iter().all(|id| engine.snapshot(id).unwrap().downloaded > 0));
    engine.set_enabled(false);
    wait_until("idle", || engine.is_idle());
    let a = engine.snapshot("a").unwrap();
    assert_eq!((a.status, a.blocked), (Status::Queued, Some(Blocked::EngineDisabled)));
    engine.set_enabled(true);
    full_speed(&server);
    assert_complete(&engine, "a", &server);
    assert_complete(&engine, "b", &server);
    assert_eq!(engine.snapshot("c").unwrap().status, Status::Paused);
}

#[test]
fn pause_all_and_resume_all() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(4 * MB));
    slow(&server);
    let engine = connect(dir.path(), &server);
    for id in ["a", "b", "c"] {
        engine.enqueue(spec(id)).unwrap();
    }
    engine.pause_all();
    wait_until("idle", || engine.is_idle());
    assert!(engine.snapshots().iter().all(|s| s.status == Status::Paused));
    full_speed(&server);
    engine.resume_all();
    for id in ["a", "b", "c"] {
        assert_complete(&engine, id, &server);
    }
}

#[test]
fn delete_removes_files_in_any_state() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(4 * MB));
    let engine = connect(dir.path(), &server);
    engine.enqueue(spec("done")).unwrap();
    assert_complete(&engine, "done", &server);
    slow(&server);
    engine.enqueue(spec("running")).unwrap();
    engine.enqueue(spec("queued")).unwrap();
    wait_until("some progress", || engine.snapshot("running").unwrap().downloaded > 0);
    for id in ["done", "running", "queued"] {
        engine.delete(id).unwrap();
        assert!(engine.snapshot(id).is_none());
        assert!(!dir.path().join(id).exists());
        assert_eq!(engine.delete(id).unwrap_err().kind, ErrorKind::UnknownJob);
    }
    assert!(fs::read_dir(dir.path()).unwrap().all(|e| e.unwrap().file_name() == ".lock"));
    // The ID is free again at once.
    full_speed(&server);
    engine.enqueue(spec("running")).unwrap();
    assert_complete(&engine, "running", &server);
}

#[test]
fn a_full_disk_is_reported_and_recoverable() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(4 * MB));
    let free = Arc::new(AtomicU64::new(MB as u64));
    let probe = free.clone();
    let engine = open(Config {
        free_space: Some(Arc::new(move |_: &Path| Ok(probe.load(Ordering::SeqCst)))),
        min_free_space: MB as u64,
        ..config(dir.path())
    });
    engine.set_server(server.config());
    engine.enqueue(spec("a")).unwrap();
    assert_eq!(wait_error(&engine, "a"), ErrorKind::DiskFull);

    // Enough to start, but something else fills the disk meanwhile.
    free.store(5 * MB as u64, Ordering::SeqCst);
    slow(&server);
    engine.resume("a").unwrap();
    wait_until("some progress", || engine.snapshot("a").unwrap().downloaded > 0);
    free.store(0, Ordering::SeqCst);
    assert_eq!(wait_error(&engine, "a"), ErrorKind::DiskFull);
    let saved = engine.snapshot("a").unwrap().downloaded;
    free.store(u64::MAX, Ordering::SeqCst);
    full_speed(&server);
    let before = server.settled();
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
    assert_eq!(server.sent() - before, 4 * MB as u64 - saved + 1);
}

/// Needs a small file system: `JGDL_SMALL_FS=/mnt/8mb cargo test -- --ignored real_enospc`.
#[test]
#[ignore = "needs a mounted 8 MiB file system"]
fn real_enospc() {
    let root = std::env::var("JGDL_SMALL_FS").unwrap();
    let server = TestServer::start(20 * MB);
    let engine = open(Config { free_space: Some(Arc::new(|_: &Path| Ok(u64::MAX))), ..config(Path::new(&root)) });
    engine.set_server(server.config());
    engine.enqueue(spec("a")).unwrap();
    assert_eq!(wait_error(&engine, "a"), ErrorKind::DiskFull);
    drop(engine);
    let engine = open(config(Path::new(&root)));
    let claimed = engine.snapshot("a").unwrap().downloaded;
    println!("claimed after a real ENOSPC: {claimed}");
    assert!(claimed > 4 * MB as u64);
    engine.delete("a").unwrap();
}

#[test]
fn a_new_token_revives_failed_downloads() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(MB));
    let engine = open(config(dir.path()));
    engine.set_server(ServerConfig::new("srv", &server.url, "expired"));
    engine.enqueue(spec("a")).unwrap();
    assert_eq!(wait_error(&engine, "a"), ErrorKind::Auth);
    engine.set_server(server.config().with_auth(AuthStyle::Query));
    assert_complete(&engine, "a", &server);
}

#[test]
fn a_failed_subtitle_does_not_fail_the_film() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(MB));
    server.set(|b| b.subtitle = None);
    let engine = connect(dir.path(), &server);
    engine.enqueue(spec("a").with_jellyfin_subtitle("item", "source", 3, "srt")).unwrap();
    let s = assert_complete(&engine, "a", &server);
    assert!(matches!(&s.subtitles[0].status, SubtitleStatus::Failed { error } if error.kind == ErrorKind::NotFound));

    server.set(|b| b.subtitle = Some(b"text".to_vec()));
    let before = server.settled();
    engine.resume("a").unwrap();
    wait_until("subtitle", || engine.snapshot("a").unwrap().subtitles[0].status == SubtitleStatus::Done);
    assert_eq!(server.sent() - before, 4); // only the subtitle
}

#[test]
fn state_survives_a_restart() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    engine.enqueue(DownloadSpec { metadata: "{\"x\":1}".into(), ..spec("done") }).unwrap();
    assert_complete(&engine, "done", &server);
    let saved = pause_midway(&engine, &server, "paused");
    slow(&server);
    engine.enqueue(spec("running")).unwrap();
    wait_until("some progress", || engine.snapshot("running").unwrap().downloaded > MB as u64);
    let locked = DownloadEngine::open(config(dir.path()), transport(&[]));
    assert_eq!(locked.err().unwrap().kind, ErrorKind::Locked);
    drop(engine);
    full_speed(&server);

    let engine = open(config(dir.path()));
    let done = engine.snapshot("done").unwrap();
    assert_eq!((done.status, done.metadata.as_str()), (Status::Completed, "{\"x\":1}"));
    assert!(done.media_path.is_some());
    let paused = engine.snapshot("paused").unwrap();
    assert_eq!((paused.status, paused.downloaded, paused.total), (Status::Paused, saved, Some(8 * MB as u64)));
    let running = engine.snapshot("running").unwrap();
    assert_eq!((running.status, running.blocked), (Status::Queued, Some(Blocked::NoServer)));
    assert!(running.downloaded > MB as u64);
    let before = server.settled();
    engine.set_server(server.config());
    assert_complete(&engine, "running", &server);
    assert_eq!(server.sent() - before, 8 * MB as u64 - running.downloaded + 1);
    assert_eq!(engine.snapshot("paused").unwrap().status, Status::Paused);
}

/// Not a test of its own: the process that `survives_sigkill` kills.
#[test]
#[ignore = "helper process"]
fn child_process() {
    let (Ok(root), Ok(url)) = (std::env::var("JGDL_ROOT"), std::env::var("JGDL_URL")) else { return };
    let engine = open(config(Path::new(&root)));
    engine.set_server(ServerConfig::new("srv", url, TOKEN));
    if engine.snapshot("a").is_none() {
        engine.enqueue(spec("a")).unwrap();
    }
    sleep(Duration::from_secs(60));
}

#[test]
fn survives_sigkill() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(16 * MB));
    slow(&server);
    let mut claimed = 0;
    // A round adds nothing if the kill comes before the first checkpoint, which a busy machine makes likely.
    for round in 0..40 {
        if round >= 8 && claimed > 2 * MB as u64 {
            break;
        }
        let before = server.settled();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "child_process", "--ignored", "--nocapture"])
            .env("JGDL_ROOT", dir.path())
            .env("JGDL_URL", &server.url)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        // Later rounds are killed at varying moments, including right at startup.
        if round % 3 != 2 {
            wait_until("child is downloading", || {
                if let Some(status) = child.try_wait().unwrap() {
                    panic!("round {round}: the child ended early ({status}) with {claimed} bytes claimed");
                }
                server.sent() > before + MB as u64
            });
        }
        sleep(Duration::from_millis(round % 8 * 13));
        child.kill().unwrap();
        child.wait().unwrap();

        // What is claimed must really be there. (A zero run would show as a difference.)
        let engine = open(config(dir.path()));
        assert_eq!(engine.recovery_issues(), []);
        let now = engine.snapshot("a").unwrap().downloaded;
        assert!(now >= claimed, "round {round}: {claimed} -> {now}");
        claimed = now;
    }
    assert!(claimed > 2 * MB as u64, "progress must accumulate over kills: {claimed}");
    full_speed(&server);
    let before = server.settled();
    let engine = connect(dir.path(), &server);
    assert_complete(&engine, "a", &server);
    assert_eq!(server.sent() - before, 16 * MB as u64 - claimed + 1);
}

#[test]
fn corrupted_progress_falls_back_to_the_previous_version() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    pause_midway(&engine, &server, "a");
    drop(engine);
    fs::write(dir.path().join("a/progress.json"), "{ garbage").unwrap();

    let engine = connect(dir.path(), &server);
    assert!(engine.snapshot("a").unwrap().downloaded > 0);
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
}

#[test]
fn unusable_progress_means_downloading_again_not_a_wrong_file() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    pause_midway(&engine, &server, "a");
    drop(engine);
    for name in ["progress.json", "progress.json.bak"] {
        fs::write(dir.path().join("a").join(name), [0u8; 100]).unwrap();
    }
    let engine = connect(dir.path(), &server);
    assert_eq!(engine.snapshot("a").unwrap().downloaded, 0);
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
}

#[test]
fn a_truncated_or_missing_media_file_is_repaired() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    pause_midway(&engine, &server, "a");
    drop(engine);
    let part = dir.path().join("a/media.part");
    fs::File::options().write(true).open(&part).unwrap().set_len(300_000).unwrap();
    let engine = connect(dir.path(), &server);
    let kept = engine.snapshot("a").unwrap().downloaded;
    assert!(kept > 0 && kept <= 300_000);
    engine.resume("a").unwrap();
    let path = assert_complete(&engine, "a", &server).media_path.unwrap();
    drop(engine);

    // A completed file that lost its end: only the end is fetched.
    fs::File::options().write(true).open(&path).unwrap().set_len(7 * MB as u64).unwrap();
    let engine = connect(dir.path(), &server);
    let s = engine.snapshot("a").unwrap();
    assert_eq!((s.status, s.media_path, s.downloaded), (Status::Failed, None, 7 * MB as u64));
    let before = server.settled();
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
    assert_eq!(server.sent() - before, MB as u64 + 1);
    drop(engine);

    fs::remove_file(&path).unwrap();
    let engine = connect(dir.path(), &server);
    assert_eq!(engine.snapshot("a").unwrap().downloaded, 0);
    engine.resume("a").unwrap();
    assert_complete(&engine, "a", &server);
}

#[test]
fn an_unreadable_job_is_reported_and_its_media_can_be_adopted() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(8 * MB));
    let engine = connect(dir.path(), &server);
    let saved = pause_midway(&engine, &server, "a");
    drop(engine);
    for name in ["job.json", "job.json.bak"] {
        fs::write(dir.path().join("a").join(name), "").unwrap();
    }
    let engine = open(config(dir.path()));
    assert!(engine.snapshots().is_empty());
    assert_eq!(engine.recovery_issues()[0].id, "a");
    assert_eq!(engine.enqueue(spec("a")).unwrap().downloaded, saved);
    assert!(engine.recovery_issues().is_empty());
    engine.set_server(server.config());
    assert_complete(&engine, "a", &server);
    drop(engine);

    // The same directory for different media must not reuse the bytes.
    for name in ["job.json", "job.json.bak"] {
        let _ = fs::remove_file(dir.path().join("a").join(name));
    }
    let engine = open(config(dir.path()));
    let other = DownloadSpec { media_path: "/Videos/other/stream.mkv".into(), ..spec("a") };
    assert_eq!(engine.enqueue(other).unwrap().downloaded, 0);
}

#[test]
fn https_needs_the_configured_ca() {
    let mut ca_params = rcgen::CertificateParams::new(vec![]).unwrap();
    ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let ca_key = rcgen::KeyPair::generate().unwrap();
    let ca = ca_params.self_signed(&ca_key).unwrap();
    let key = rcgen::KeyPair::generate().unwrap();
    let issuer = rcgen::Issuer::new(ca_params, ca_key);
    let cert = rcgen::CertificateParams::new(vec!["localhost".into()]).unwrap().signed_by(&key, &issuer).unwrap();
    let tls = rustls::ServerConfig::builder_with_provider(crypto())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert.der().clone()], key.serialize_der().try_into().unwrap())
        .unwrap();
    let server = TestServer::start_with(2 * MB, Some(Arc::new(tls).into()));
    let dir = tempdir().unwrap();

    let engine = connect(dir.path(), &server);
    engine.enqueue(spec("a")).unwrap();
    assert_eq!(wait_error(&engine, "a"), ErrorKind::Tls);
    drop(engine);

    // Trust added later, e.g. after the user installed the CA: the failed job recovers.
    let engine = DownloadEngine::open(config(dir.path()), transport(&[ca.der().clone()])).unwrap();
    engine.set_server(server.config());
    assert_complete(&engine, "a", &server);
}

/// How the app starts: nothing may run until the foreground service is up.
#[test]
fn opening_disabled_starts_nothing_until_enabled() {
    let (dir, server) = (tempdir().unwrap(), TestServer::start(MB));
    let engine = open(Config { start_enabled: false, ..config(dir.path()) });
    engine.set_server(server.config());
    engine.enqueue(spec("a")).unwrap();
    engine.notify_network_available();
    sleep(Duration::from_millis(100));
    assert_eq!(engine.snapshot("a").unwrap().blocked, Some(Blocked::EngineDisabled));
    assert!(engine.is_idle() && server.log().requests.is_empty());
    engine.set_enabled(true);
    assert_complete(&engine, "a", &server);
}

/// `JGDL_URL=http://127.0.0.1:8096 JGDL_TOKEN=… JGDL_FILE=/path/served cargo test --release -- --ignored external_server`
#[test]
#[ignore = "needs a running server"]
fn external_server() {
    let var = |name| std::env::var(name).unwrap();
    let dir = tempdir().unwrap();
    for (id, auth) in [("header", AuthStyle::Header), ("query", AuthStyle::Query)] {
        let engine = DownloadEngine::open(Config::new(dir.path()), transport(&[])).unwrap();
        engine.set_server(ServerConfig::new("srv", var("JGDL_URL"), var("JGDL_TOKEN")).with_auth(auth));
        engine.enqueue(spec(id)).unwrap();
        wait_until("progress", || engine.snapshot(id).unwrap().downloaded > 0);
        engine.pause(id).unwrap();
        engine.resume(id).unwrap();
        let start = std::time::Instant::now();
        let s = wait_status(&engine, id, Status::Completed);
        println!("{id}: {} bytes in {:?}", s.downloaded, start.elapsed());
        let same = Command::new("cmp").arg(s.media_path.unwrap()).arg(var("JGDL_FILE")).status().unwrap();
        assert!(same.success());
        engine.delete(id).unwrap();
    }
}
