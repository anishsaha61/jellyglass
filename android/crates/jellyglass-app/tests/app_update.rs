//! Updates of the app itself: tables for the state machine, and once with real threads, database and
//! HTTP against a small release server.

use jellyglass_app::{
    core::{
        images::Artwork,
        playback::Decoders,
        session::{FileStore, SecretStore, JELLYFIN},
        DeviceInfo,
    },
    store::Store,
    updates::{Package, Release, Source, APP_ID},
    *,
};
use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const HOUR: i64 = 3_600_000;
const NOW: i64 = 1_000 * HOUR;

fn installed() -> Package {
    Package {
        package: APP_ID.into(),
        version_name: "1.0.0".into(),
        version_code: 10,
        signers: vec!["aa".into()],
    }
}

fn release(version: &str, build: i64) -> Release {
    Release {
        version: version.into(),
        notes: "- New".into(),
        build: Some(build),
        size: 100,
        apk_url: String::new(),
        checksum_url: String::new(),
        digest: None,
    }
}

fn start_with(package: Package, saved: SavedUpdate) -> (State, Vec<Effect>) {
    let mut s = State::default();
    update(&mut s, Msg::Started);
    update(&mut s, Msg::Shown);
    let data = LocalData {
        installed: Some(package),
        app_update: saved,
        ..Default::default()
    };
    let fx = update(&mut s, Msg::Local(Box::new(data)));
    (s, fx)
}

fn check_of(fx: &[Effect]) -> Option<(u64, i64)> {
    fx.iter().find_map(|e| match e {
        Effect::CheckAppUpdate {
            generation,
            not_before,
        } => Some((*generation, *not_before)),
        _ => None,
    })
}

fn download_of(fx: &[Effect]) -> Option<u64> {
    fx.iter().find_map(|e| match e {
        Effect::DownloadAppUpdate { generation, .. } => Some(*generation),
        _ => None,
    })
}

fn answer(
    s: &mut State,
    generation: u64,
    result: Result<Checked, AppError>,
    at: i64,
) -> Vec<Effect> {
    update(
        s,
        Msg::AppUpdateChecked {
            generation,
            result,
            retry_at: None,
            at,
        },
    )
}

fn found(r: Release) -> Result<Checked, AppError> {
    Ok(Checked::Asked(Some(r)))
}

fn say(s: &mut State, cmd: UpdateCmd) -> Vec<Effect> {
    update(s, Msg::AppUpdate(cmd))
}

/// 1.1.0 was found and is on offer.
fn offered() -> State {
    let (mut s, fx) = start_with(installed(), SavedUpdate::default());
    let (generation, _) = check_of(&fx).unwrap();
    answer(&mut s, generation, found(release("1.1.0", 11)), NOW);
    assert!(s.app_update.prompt);
    s
}

/// Up to the point where the file is there.
fn downloaded(s: &mut State) -> Vec<Effect> {
    let generation = download_of(&say(s, UpdateCmd::Start)).unwrap();
    update(
        s,
        Msg::AppUpdateProgress {
            generation,
            done: 40,
        },
    );
    assert_eq!(s.app_update.stage, UpdateStage::Downloading { done: 40 });
    update(
        s,
        Msg::AppUpdateDownloaded {
            generation,
            result: Ok(()),
        },
    )
}

#[test]
fn asks_at_start_and_then_twice_a_day() {
    let mut s = offered();
    let saved = s.app_update.saved.clone();
    assert_eq!(
        (saved.checked_at, saved.next_check),
        (Some(NOW), NOW + 12 * HOUR)
    );
    // The runner compares this with the clock.
    let (generation, not_before) = check_of(&update(&mut s, Msg::Shown)).unwrap();
    assert_eq!(not_before, NOW + 12 * HOUR);
    assert_eq!(check_of(&update(&mut s, Msg::Shown)), None, "one at a time");
    let fx = answer(&mut s, generation, Ok(Checked::NotDue), NOW + 1);
    assert_eq!((fx, s.app_update.check.refreshing), (vec![], false));
    assert_eq!(s.app_update.check.fetched_at, Some(NOW));
    // By hand: now.
    assert_eq!(check_of(&say(&mut s, UpdateCmd::Check)).unwrap().1, 0);
}

#[test]
fn a_tap_during_the_automatic_check_is_not_lost() {
    let mut s = offered();
    let (generation, _) = check_of(&update(&mut s, Msg::Shown)).unwrap();
    assert_eq!(say(&mut s, UpdateCmd::Check), []);
    let fx = answer(&mut s, generation, Ok(Checked::NotDue), NOW + 1);
    assert_eq!(check_of(&fx).unwrap().1, 0);
}

#[test]
fn failures_are_quiet_and_not_repeated_at_once() {
    let (mut s, fx) = start_with(installed(), SavedUpdate::default());
    let (generation, _) = check_of(&fx).unwrap();
    let error = AppError::new(ErrorKind::Offline, "message", "");
    answer(&mut s, generation, Err(error.clone()), NOW);
    assert_eq!(s.app_update.check.error, Some(error.clone()));
    assert!(s.notices.is_empty() && !s.app_update.prompt);
    assert_eq!(s.app_update.saved.next_check, NOW + HOUR / 4);
    // GitHub names the time.
    let (generation, _) = check_of(&say(&mut s, UpdateCmd::Check)).unwrap();
    update(
        &mut s,
        Msg::AppUpdateChecked {
            generation,
            result: Err(error),
            retry_at: Some(NOW + HOUR),
            at: NOW,
        },
    );
    assert_eq!(s.app_update.saved.next_check, NOW + HOUR);
}

#[test]
fn builds_with_a_throwaway_key_do_nothing() {
    let package = Package {
        package: format!("{APP_ID}.debug"),
        ..installed()
    };
    let saved = SavedUpdate {
        offer: Some(release("1.1.0", 11)),
        wanted: true,
        ..Default::default()
    };
    let (mut s, fx) = start_with(package, saved);
    assert_eq!((check_of(&fx), download_of(&fx)), (None, None));
    assert_eq!(
        s.app_update.unavailable,
        Some(updates::Unavailable::ThrowawayKey)
    );
    assert_eq!(say(&mut s, UpdateCmd::Check), []);
    assert_eq!(say(&mut s, UpdateCmd::Start), []);
    assert!(!s.app_update.prompt);
}

#[test]
fn later_and_skip() {
    let mut s = offered();
    say(&mut s, UpdateCmd::Later(NOW));
    assert!(!s.app_update.prompt);
    let again = |saved: &SavedUpdate, r: Release, at: i64| {
        let (mut s, fx) = start_with(installed(), saved.clone());
        assert!(!s.app_update.prompt, "not before the clock was read");
        answer(&mut s, check_of(&fx).unwrap().0, found(r), at);
        s.app_update.prompt
    };
    let saved = s.app_update.saved.clone();
    assert!(!again(&saved, release("1.1.0", 11), NOW + 23 * HOUR));
    assert!(again(&saved, release("1.1.0", 11), NOW + 24 * HOUR));
    assert!(
        again(&saved, release("1.1.1", 12), NOW + HOUR),
        "another version is news"
    );
    assert!(
        again(&saved, release("1.1.0", 11), NOW - 100 * HOUR),
        "the clock was set back"
    );

    let mut s = offered();
    say(&mut s, UpdateCmd::Skip);
    let saved = s.app_update.saved.clone();
    assert!(!again(&saved, release("1.1.0", 11), NOW + 1000 * HOUR));
    assert!(again(&saved, release("1.1.1", 12), NOW + HOUR));
    // Settings still offers it.
    assert!(s.app_update.offer().is_some());
    assert!(download_of(&say(&mut s, UpdateCmd::Start)).is_some());
    assert_eq!(s.app_update.saved.skipped, None);
}

#[test]
fn one_tap_downloads_and_installs() {
    let mut s = offered();
    let fx = downloaded(&mut s);
    assert_eq!(fx, [Effect::InstallAppUpdate]);
    assert_eq!(s.app_update.stage, UpdateStage::Installing);
    update(&mut s, Msg::AppInstall(InstallResult::NeedsPermission));
    assert_eq!(
        say(&mut s, UpdateCmd::OpenPermission),
        [Effect::AskInstallPermission]
    );
    // Back from the settings: Android knows whether it is allowed now.
    assert!(update(&mut s, Msg::Shown).contains(&Effect::InstallAppUpdate));
    update(&mut s, Msg::AppInstall(InstallResult::Declined));
    assert_eq!(
        (&s.app_update.stage, s.app_update.saved.wanted),
        (&UpdateStage::Ready, false)
    );
    assert_eq!(say(&mut s, UpdateCmd::Install), [Effect::InstallAppUpdate]);
    update(
        &mut s,
        Msg::AppInstall(InstallResult::Failed(AppError::platform(""))),
    );
    assert!(matches!(s.app_update.stage, UpdateStage::Failed(_)));
    assert!(
        download_of(&say(&mut s, UpdateCmd::Start)).is_some(),
        "try again"
    );
}

#[test]
fn never_installs_unasked() {
    // The app is in the background when the download ends.
    let mut s = offered();
    let generation = download_of(&say(&mut s, UpdateCmd::Start)).unwrap();
    say(&mut s, UpdateCmd::Hide);
    update(&mut s, Msg::Hidden);
    let fx = update(
        &mut s,
        Msg::AppUpdateDownloaded {
            generation,
            result: Ok(()),
        },
    );
    assert_eq!(
        (fx, &s.app_update.stage, s.app_update.prompt),
        (vec![], &UpdateStage::Ready, true)
    );

    // A film is about to start.
    let mut s = offered();
    let generation = download_of(&say(&mut s, UpdateCmd::Start)).unwrap();
    s.account = Some(Account {
        server_id: "srv".into(),
        server_url: "https://h".into(),
        server_name: "Home".into(),
        user_id: "u".into(),
        user_name: "n".into(),
    });
    update(
        &mut s,
        Msg::Play {
            item_id: "m".into(),
            from: PlayFrom::Start,
        },
    );
    assert!(s.preparing.is_some());
    assert_eq!(
        update(
            &mut s,
            Msg::AppUpdateDownloaded {
                generation,
                result: Ok(())
            }
        ),
        []
    );
    assert_eq!(s.app_update.stage, UpdateStage::Ready);

    // Cancelled just before the end.
    let mut s = offered();
    let generation = download_of(&say(&mut s, UpdateCmd::Start)).unwrap();
    assert!(say(&mut s, UpdateCmd::Cancel).contains(&Effect::CancelAppUpdate));
    assert_eq!(
        update(
            &mut s,
            Msg::AppUpdateDownloaded {
                generation,
                result: Ok(())
            }
        ),
        []
    );
    assert_eq!(
        (&s.app_update.stage, s.app_update.prompt),
        (&UpdateStage::Idle, true)
    );
}

#[test]
fn goes_on_after_the_process_ended() {
    let mut s = offered();
    downloaded(&mut s);
    let saved = s.app_update.saved.clone();
    assert!(saved.wanted);
    // Killed before it was installed, e.g. when the permission was given.
    let (mut s, fx) = start_with(installed(), saved.clone());
    let generation = download_of(&fx).unwrap();
    let fx = update(
        &mut s,
        Msg::AppUpdateDownloaded {
            generation,
            result: Ok(()),
        },
    );
    assert_eq!((fx, &s.app_update.stage), (vec![], &UpdateStage::Ready));

    // Killed because it was installed.
    let new = Package {
        version_name: "1.1.0".into(),
        version_code: 11,
        ..installed()
    };
    let (s, fx) = start_with(new, saved);
    assert_eq!(download_of(&fx), None);
    assert!(fx.contains(&Effect::CleanAppUpdates(None)));
    assert_eq!((s.app_update.offer(), s.app_update.prompt), (None, false));
}

#[test]
fn a_newer_offer_waits_for_the_one_in_progress() {
    let mut s = offered();
    say(&mut s, UpdateCmd::Start);
    let (generation, _) = check_of(&say(&mut s, UpdateCmd::Check)).unwrap();
    answer(&mut s, generation, found(release("1.2.0", 12)), NOW);
    assert_eq!(s.app_update.offer().unwrap().version, "1.1.0");
    say(&mut s, UpdateCmd::Cancel);
    let (generation, _) = check_of(&say(&mut s, UpdateCmd::Check)).unwrap();
    answer(&mut s, generation, found(release("1.2.0", 12)), NOW);
    assert_eq!(s.app_update.offer().unwrap().version, "1.2.0");
}

// ---- with everything real but Android and GitHub --------------------------------------------------

#[derive(Default)]
struct Phone {
    log: Mutex<Vec<String>>,
    /// What the APK file claims to be.
    apk: Mutex<Package>,
}

impl Platform for Phone {
    fn launch_player(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn player_ready(&self, _: &str) {}
    fn close_player(&self, _: &str) {}
    fn start_download_service(&self) -> Result<(), String> {
        Ok(())
    }
    fn stop_download_service(&self) {}
    fn move_to_back(&self) {}
}

impl Installer for Phone {
    fn inspect(&self, apk: &Path) -> Result<Package, String> {
        assert!(apk.exists());
        Ok(self.apk.lock().unwrap().clone())
    }
    fn install(&self, apk: &Path, sha256: &str) {
        let text = std::fs::read_to_string(apk).unwrap();
        self.log
            .lock()
            .unwrap()
            .push(format!("install {text} {}", sha256.len()));
    }
    fn cancel(&self) {}
    fn ask_permission(&self) {}
}

const APK: &str = "not really an apk";

fn github() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let base = url.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut lines = BufReader::new(stream.try_clone().unwrap())
                .lines()
                .map_while(Result::ok);
            let first = lines.next().unwrap_or_default();
            lines.take_while(|l| !l.is_empty()).for_each(drop);
            let body = if first.contains("/releases?") {
                format!(
                    r#"[{{"tag_name":"android-v1.1.0","body":"- New\n\n---\n(build 11)","assets":[
                    {{"name":"jellyglass.apk","size":{},"browser_download_url":"{base}/apk"}},
                    {{"name":"jellyglass.apk.sha256","size":1,"browser_download_url":"{base}/sum"}}]}}]"#,
                    APK.len()
                )
            } else if first.contains("/sum") {
                // sha256sum of APK
                "1759b044e6f51968e04427a0385e3da4bf45314a093997ee9e612349e63bdc4f  jellyglass.apk"
                    .into()
            } else {
                APK.into()
            };
            let _ = write!(
                stream,
                "HTTP/1.1 200 X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    url
}

fn run(dir: &Path, url: &str, installed: Package) -> (App, Arc<Phone>) {
    let phone = Arc::new(Phone::default());
    *phone.apk.lock().unwrap() = Package {
        version_name: "1.1.0".into(),
        version_code: 11,
        ..self::installed()
    };
    let ports = Ports {
        platform: phone.clone(),
        secrets: Arc::new(FileStore(dir.join("secrets"))),
        store: Store::open(&dir.join("db")).unwrap().0,
        database_reset: false,
        engine: None,
        artwork: Arc::new(Artwork::new(dir.join("artwork"))),
        device: DeviceInfo {
            name: "Test".into(),
            id: "d".into(),
            version: "0".into(),
        },
        decoders: Decoders::default(),
        self_update: Some(SelfUpdate {
            installed,
            source: Source::test(url).unwrap(),
            dir: dir.join("updates"),
            installer: phone.clone(),
        }),
    };
    let app = App::new(ports, Arc::new(|| {}));
    app.send(Msg::Shown);
    (app, phone)
}

fn until(app: &App, what: &str, f: impl Fn(&AppUpdate) -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !app.read(|s| f(&s.app_update)) {
        assert!(
            Instant::now() < end,
            "timed out: {what}\n{:#?}",
            app.read(|s| s.app_update.clone())
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn from_the_check_to_the_installed_version() {
    let (dir, url) = (tempfile::tempdir().unwrap(), github());
    FileStore(dir.path().join("secrets"))
        .save(JELLYFIN, "a sign-in")
        .unwrap();
    let (app, phone) = run(dir.path(), &url, installed());
    until(&app, "offer", |u| u.prompt);

    // Signed by somebody else.
    phone.apk.lock().unwrap().signers = vec!["bb".into()];
    app.send(Msg::AppUpdate(UpdateCmd::Start));
    until(
        &app,
        "refusal",
        |u| matches!(&u.stage, UpdateStage::Failed(e) if e.message.contains("not signed with the key")),
    );
    assert_eq!(
        std::fs::read_dir(dir.path().join("updates"))
            .unwrap()
            .count(),
        0,
        "the file is gone"
    );
    assert!(phone.log.lock().unwrap().is_empty());

    phone.apk.lock().unwrap().signers = vec!["aa".into()];
    app.send(Msg::AppUpdate(UpdateCmd::Start));
    until(&app, "installing", |u| u.stage == UpdateStage::Installing);
    let end = Instant::now() + Duration::from_secs(5);
    while phone.log.lock().unwrap().is_empty() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(*phone.log.lock().unwrap(), [format!("install {APK} 64")]);
    drop(app);

    // The new version starts with the data of the old one.
    std::thread::sleep(Duration::from_millis(200));
    let new = phone.apk.lock().unwrap().clone();
    let (app, _) = run(dir.path(), &url, new);
    until(&app, "loaded", |u| {
        u.installed.is_some() && !u.check.refreshing
    });
    assert!(app.read(|s| s.app_update.offer().is_none() && !s.app_update.prompt));
    assert!(
        app.read(|s| s.app_update.check.fetched_at.is_some()),
        "remembers the last check"
    );
    until(&app, "cleaned", |_| {
        std::fs::read_dir(dir.path().join("updates"))
            .unwrap()
            .count()
            == 0
    });
    assert_eq!(
        FileStore(dir.path().join("secrets"))
            .load(JELLYFIN)
            .as_deref(),
        Some("a sign-in")
    );
}
