//! The whole app without a UI: real threads, SQLite, HTTP and download engine, against a small mock
//! Jellyfin. Its user-data endpoint follows the source of Jellyfin 12.4 (`UpdateItemUserData`:
//! only sent fields change, `LastPlayedDate` is stored as given); it is not a real server.

use jellyglass_app::{
    core::{
        http::tls_client_config,
        images::Artwork,
        playback::{Decoders, PlayerState},
        session::{FileStore, SecretStore, JELLYFIN},
        DeviceInfo,
    },
    downloads::{http::ReqwestTransport, Config, DownloadEngine, Status},
    store::Store,
    *,
};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const TOKEN: &str = "TOKEN-0123456789";
const MIN: i64 = 60_000;

#[derive(Default)]
struct Server {
    /// Hang up on everyone.
    down: bool,
    /// Status for `GET /Items/m`, if not 200.
    item_status: Option<u16>,
    user_data: Value,
    /// "METHOD /path" and JSON body.
    log: Vec<(String, Value)>,
}

type Shared = Arc<Mutex<Server>>;

fn media() -> Vec<u8> {
    (0..300_000u32).map(|i| (i % 251) as u8).collect()
}

fn film(s: &Server) -> Value {
    json!({
        "Id": "m", "Name": "Film é", "Type": "Movie", "RunTimeTicks": 60_000_000_000i64, "UserData": s.user_data, "Chapters": [{ "StartPositionTicks": 0, "Name": "A" }, { "StartPositionTicks": 600_000_000, "Name": "B" }], "ImageTags": { "Primary": "p" },
        "ProviderIds": { "Tmdb": "42", "Imdb": null },
        "MediaSources": [{ "Id": "src", "Container": "mkv", "MediaStreams": [
            { "Type": "Video", "Index": 0, "Codec": "h264" },
            { "Type": "Audio", "Index": 1, "Codec": "aac", "DisplayTitle": "Hindi" },
            { "Type": "Subtitle", "Index": 2, "Codec": "subrip", "DisplayTitle": "English", "IsExternal": true, "IsTextSubtitleStream": true },
        ]}],
    })
}

fn respond(s: &mut Server, line: &str, body: &Value) -> (u16, Value) {
    let (method, path) = line.split_once(' ').unwrap();
    match (method, path) {
        ("GET", "/System/Info/Public") => (
            200,
            json!({ "Id": "srv", "ServerName": "Home", "Version": "12.4.0" }),
        ),
        ("GET", "/System/Configuration") => (
            200,
            json!({ "MinResumePct": 5, "MaxResumePct": 90, "MinResumeDurationSeconds": 300 }),
        ),
        ("POST", "/Users/AuthenticateByName") => (
            200,
            json!({ "AccessToken": TOKEN, "User": { "Id": "u", "Name": "n" } }),
        ),
        ("GET", "/UserViews" | "/Shows/NextUp" | "/Items/m/Similar") => {
            (200, json!({ "Items": [] }))
        }
        ("GET", "/UserItems/Resume") => (200, json!({ "Items": [film(s)] })),
        ("GET", "/Items/m") => match s.item_status {
            Some(status) => (status, Value::Null),
            None => (200, film(s)),
        },
        ("POST", "/Items/m/PlaybackInfo") => {
            let mut source = film(s)["MediaSources"][0].take();
            source["SupportsDirectPlay"] = true.into();
            (
                200,
                json!({ "PlaySessionId": "ps", "MediaSources": [source] }),
            )
        }
        ("POST", "/UserItems/m/UserData") => {
            for (k, v) in body.as_object().unwrap() {
                s.user_data[k] = v.clone();
            }
            (200, s.user_data.clone())
        }
        ("GET", "/MediaSegments/m") => (
            200,
            json!({ "Items": [{ "Type": "Intro", "StartTicks": 0, "EndTicks": 300_000_000 }] }),
        ),
        ("GET", "/Items/m/Images/Primary") => (200, json!("a picture")),
        ("GET", "/api/v3/system/status") => (200, json!({ "appName": "Radarr", "version": "5.0" })),
        ("GET", "/api/v3/movie") => (
            200,
            json!([{ "id": 7, "title": "Film", "tmdbId": 42, "monitored": true }]),
        ),
        ("POST", "/api/v3/command") => (201, json!({ "id": 1, "name": "MoviesSearch" })),
        ("POST", _) if path.starts_with("/Sessions/") => (204, Value::Null),
        _ => (404, Value::Null),
    }
}

fn serve_one(shared: &Shared, stream: TcpStream) -> Option<()> {
    let mut r = BufReader::new(stream.try_clone().ok()?);
    let mut w = stream;
    let mut line = String::new();
    r.read_line(&mut line).ok()?;
    let (mut len, mut range) = (0, None);
    loop {
        let mut h = String::new();
        if r.read_line(&mut h).ok()? == 0 || h.trim().is_empty() {
            break;
        }
        let (k, v) = h.split_once(':')?;
        match k.to_ascii_lowercase().as_str() {
            "content-length" => len = v.trim().parse().ok()?,
            "range" => range = Some(v.trim().trim_start_matches("bytes=").to_owned()),
            _ => {}
        }
    }
    let mut body = vec![0; len];
    r.read_exact(&mut body).ok()?;
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
    let line = line
        .split(['?'])
        .next()?
        .trim_end()
        .trim_end_matches(" HTTP/1.1")
        .to_owned();
    let mut s = shared.lock().unwrap();
    if s.down {
        return None;
    }
    s.log.push((line.clone(), body.clone()));
    if line == "GET /Videos/m/stream.mkv" {
        let all = media();
        let (from, to) = match &range {
            Some(r) => {
                let (a, b) = r.split_once('-')?;
                (
                    a.parse().ok()?,
                    b.parse().unwrap_or(all.len() - 1).min(all.len() - 1),
                )
            }
            None => (0, all.len() - 1),
        };
        let head = if range.is_some() {
            format!("206 X\r\nContent-Range: bytes {from}-{to}/{}", all.len())
        } else {
            "200 X".into()
        };
        let part = &all[from..=to];
        write!(w, "HTTP/1.1 {head}\r\nETag: \"1\"\r\nAccept-Ranges: bytes\r\nContent-Type: video/x-matroska\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", part.len()).ok()?;
        return w.write_all(part).ok();
    }
    let (status, text) = if line == "GET /Videos/m/src/Subtitles/2/0/Stream.vtt" {
        (200, "WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n".to_owned())
    } else {
        let (status, v) = respond(&mut s, &line, &body);
        (
            status,
            if v.is_null() {
                String::new()
            } else {
                v.to_string()
            },
        )
    };
    let len = if status == 204 {
        String::new()
    } else {
        format!("Content-Length: {}\r\n", text.len())
    };
    write!(
        w,
        "HTTP/1.1 {status} X\r\n{len}Connection: close\r\n\r\n{text}"
    )
    .ok()
}

fn server() -> (String, Shared) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let shared = Shared::default();
    shared.lock().unwrap().user_data = json!({ "PlaybackPositionTicks": 0, "Played": false });
    let s = shared.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let s = s.clone();
            std::thread::spawn(move || serve_one(&s, stream));
        }
    });
    (url, shared)
}

#[derive(Default)]
struct Phone(Mutex<Vec<String>>);

impl Phone {
    fn note(&self, what: impl Into<String>) {
        self.0.lock().unwrap().push(what.into());
    }

    fn saw(&self, what: &str) -> bool {
        self.0.lock().unwrap().iter().any(|w| w == what)
    }
}

impl Platform for Phone {
    fn launch_player(&self, _: &str) -> Result<(), String> {
        self.note("launch");
        Ok(())
    }
    fn player_ready(&self, _: &str) {
        self.note("ready");
    }
    fn close_player(&self, _: &str) {
        self.note("close");
    }
    fn start_download_service(&self) -> Result<(), String> {
        self.note("service on");
        Ok(())
    }
    fn stop_download_service(&self) {
        self.note("service off");
    }
    fn move_to_back(&self) {
        self.note("back");
    }
}

fn wait<T>(what: &str, mut f: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(v) = f() {
            return v;
        }
        assert!(Instant::now() < end, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn until(app: &App, what: &str, f: impl Fn(&State) -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !app.read(&f) {
        assert!(
            Instant::now() < end,
            "timed out: {what}\n{:#?}",
            app.read(|s| (
                s.login.clone(),
                s.connection,
                s.notices.clone(),
                s.pages.clone()
            ))
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn start(dir: &Path) -> (App, Arc<Phone>) {
    let engine = wait("engine lock", || {
        let transport = ReqwestTransport::with_rustls_config(tls_client_config().unwrap()).unwrap();
        let config = Config {
            start_enabled: false,
            min_free_space: 0,
            ..Config::new(dir.join("downloads"))
        };
        DownloadEngine::open(config, Arc::new(transport)).ok()
    });
    let (store, reset) = Store::open(&dir.join("jellyglass.db")).unwrap();
    let phone = Arc::new(Phone::default());
    let app = App::new(
        Ports {
            platform: phone.clone(),
            secrets: Arc::new(FileStore(dir.join("secrets"))),
            store,
            database_reset: reset.is_some(),
            engine: Some(Arc::new(engine)),
            device: DeviceInfo {
                name: "Test".into(),
                id: "d".into(),
                version: "0".into(),
            },
            artwork: Arc::new(Artwork::new(dir.join("artwork"))),
            decoders: Decoders::default(),
            self_update: None,
        },
        Arc::new(|| {}),
    );
    app.send(Msg::Shown);
    until(&app, "saved data", |s| s.ready);
    (app, phone)
}

fn sign_in(app: &App, url: &str) {
    app.send(Msg::Connect {
        address: url.into(),
    });
    until(app, "server", |s| s.login.server.is_some());
    app.send(Msg::Login {
        user: "n".into(),
        password: Secret("pw".into()),
    });
    until(app, "home", |s| {
        s.home().is_some_and(|h| h.resume.len() == 1)
    });
}

fn play(app: &App) -> (String, Value) {
    app.send(Msg::Play {
        item_id: "m".into(),
        from: PlayFrom::Resume,
    });
    until(app, "player", |s| s.playing.is_some());
    let id = app.read(|s| s.playing.as_ref().unwrap().session.id.clone());
    let request = serde_json::from_str(&app.play_request(&id).unwrap()).unwrap();
    (id, request)
}

fn player(app: &App, id: &str, event: PlayerEvent, position_ms: i64, at: i64) {
    app.send(Msg::Player {
        session_id: id.into(),
        event,
        state: PlayerState {
            position_ms,
            ..Default::default()
        },
        at,
    });
}

fn posts(s: &Shared, path: &str) -> Vec<Value> {
    s.lock()
        .unwrap()
        .log
        .iter()
        .filter(|(l, _)| l == &format!("POST {path}"))
        .map(|(_, b)| b.clone())
        .collect()
}

#[test]
fn stream_from_login_to_stop() {
    let (url, server) = server();
    let dir = tempfile::tempdir().unwrap();
    let (app, phone) = start(dir.path());
    sign_in(&app, &url);
    let (id, request) = play(&app);
    assert_eq!(
        (&request["v"], &request["sessionId"]),
        (&json!(1), &json!(id))
    );
    assert!(request["authorization"].as_str().unwrap().contains(TOKEN));
    wait("launch", || phone.saw("launch").then_some(()));
    player(&app, &id, PlayerEvent::Started, 0, 1);
    player(&app, &id, PlayerEvent::Stopped, 50 * MIN, 2);
    wait("stop report", || {
        (posts(&server, "/Sessions/Playing/Stopped").len() == 1).then_some(())
    });
    assert_eq!(
        posts(&server, "/Sessions/Playing/Stopped")[0]["PositionTicks"],
        json!(30_000_000_000i64)
    );
    wait("cleaned up", || {
        app.play_request(&id).is_none().then_some(())
    });

    // The token is where it belongs and nowhere else.
    assert!(!app.read(|s| format!("{s:?}")).contains(TOKEN));
    app.send(Msg::Hidden);
    drop(app);
    for name in ["jellyglass.db", "jellyglass.db-wal"] {
        let bytes = std::fs::read(dir.path().join(name)).unwrap_or_default();
        assert!(
            !bytes.windows(TOKEN.len()).any(|w| w == TOKEN.as_bytes()),
            "token in {name}"
        );
    }

    // A second start is signed in, and shows the cached page although the server is gone.
    server.lock().unwrap().down = true;
    let (app, _) = start(dir.path());
    until(&app, "cached home", |s| {
        s.home().is_some_and(|h| h.resume.len() == 1)
    });
    until(&app, "offline", |s| s.connection == Connection::Offline);
}

/// Download, watch offline, restart the app offline, come back online.
fn offline_round(before_sync: impl FnOnce(&mut Server)) -> (App, Shared, tempfile::TempDir) {
    let (url, server) = server();
    let dir = tempfile::tempdir().unwrap();
    let (app, phone) = start(dir.path());
    sign_in(&app, &url);
    app.send(Msg::AddDownload {
        item_id: "m".into(),
    });
    wait("service start", || phone.saw("service on").then_some(()));
    app.send(Msg::DownloadServiceStarted);
    until(&app, "download", |s| {
        s.downloads
            .jobs
            .iter()
            .any(|j| j.status == Status::Completed)
    });
    wait("service stop", || phone.saw("service off").then_some(()));

    server.lock().unwrap().down = true;
    let (id, request) = play(&app);
    let path = request["url"]
        .as_str()
        .unwrap()
        .strip_prefix("file://")
        .unwrap()
        .to_owned();
    assert_eq!(std::fs::read(path).unwrap(), media());
    assert_eq!(request["externalSubtitles"][0]["index"], 2);
    assert_eq!(request["audio"][0]["label"], "Hindi");
    assert_eq!(request["authorization"], "");
    // Chapters and segments are kept with the download.
    assert_eq!(request["chapters"][1]["startMs"], 60_000);
    assert_eq!(request["segments"][0]["endMs"], 30_000);
    assert_eq!(request["details"]["method"], "Downloaded file");
    player(&app, &id, PlayerEvent::Stopped, 50 * MIN, 1_798_624_800_123);
    until(&app, "queued", |s| {
        s.pending.contains_key("m") && s.playing.is_none()
    });
    wait("saved", || app.play_request(&id).is_none().then_some(()));
    drop(app);

    let (app, _) = start(dir.path());
    until(&app, "still queued", |s| {
        s.pending.contains_key("m") && s.connection == Connection::Offline
    });
    assert!(posts(&server, "/UserItems/m/UserData").is_empty());
    {
        let mut s = server.lock().unwrap();
        s.down = false;
        before_sync(&mut s);
    }
    app.send(Msg::NetworkAvailable);
    (app, server, dir)
}

fn synced(app: &App) {
    until(app, "synced", |s| s.pending.is_empty());
}

#[test]
fn offline_progress_arrives_with_its_original_date() {
    let (app, server, _dir) = offline_round(|_| {});
    synced(&app);
    let want = json!({ "PlaybackPositionTicks": 30_000_000_000i64, "LastPlayedDate": "2026-12-30T10:00:00.123Z" });
    assert_eq!(posts(&server, "/UserItems/m/UserData"), [want]);
    assert_eq!(
        server.lock().unwrap().user_data["Played"],
        false,
        "fields that were not sent stay"
    );
    assert!(
        posts(&server, "/Sessions/Playing/Stopped").is_empty(),
        "never replayed as a live report"
    );
    app.send(Msg::NetworkAvailable);
    until(&app, "online", |s| s.connection == Connection::Online);
}

#[test]
fn newer_progress_on_the_server_is_kept() {
    let (app, server, _dir) =
        offline_round(|s| s.user_data["LastPlayedDate"] = "2026-12-30T10:00:01.0000000Z".into());
    synced(&app);
    assert!(posts(&server, "/UserItems/m/UserData").is_empty());
}

#[test]
fn progress_of_a_deleted_item_is_dropped() {
    let (app, server, _dir) = offline_round(|s| s.item_status = Some(404));
    synced(&app);
    assert!(posts(&server, "/UserItems/m/UserData").is_empty());
}

#[test]
fn a_server_error_keeps_the_progress_for_later() {
    let (app, server, _dir) = offline_round(|s| s.item_status = Some(500));
    wait("an attempt", || {
        server
            .lock()
            .unwrap()
            .log
            .iter()
            .rev()
            .any(|(l, _)| l == "GET /Items/m")
            .then_some(())
    });
    until(&app, "online", |s| s.connection == Connection::Online);
    assert!(app.read(|s| s.pending.contains_key("m")));
    server.lock().unwrap().item_status = None;
    app.send(Msg::NetworkAvailable);
    synced(&app);
    assert_eq!(posts(&server, "/UserItems/m/UserData").len(), 1);
}

#[test]
fn an_expired_token_keeps_the_progress_and_asks_for_sign_in() {
    let (app, _server, _dir) = offline_round(|s| s.item_status = Some(401));
    until(&app, "signed out", |s| {
        s.account.is_none() && s.login.expired.is_some()
    });
    assert!(app.read(|s| s.pending.contains_key("m") && s.local_copy("m").is_some()));
    assert!(app.client().is_none());
}

#[test]
fn a_sign_in_saved_by_the_first_version_is_taken_over() {
    let (url, server) = server();
    let dir = tempfile::tempdir().unwrap();
    let secrets = FileStore(dir.path().join("secrets"));
    let old = json!({ "server_url": url, "server_name": "Home", "user_id": "u", "user_name": "n", "token": TOKEN });
    secrets.save(JELLYFIN, &old.to_string()).unwrap();

    // The server is away: nothing is lost, the form knows the address.
    server.lock().unwrap().down = true;
    let (app, _) = start(dir.path());
    assert!(app.read(|s| s.account.is_none()));
    let expired = app.read(|s| s.login.expired.clone()).unwrap();
    assert_eq!((expired.server_url, expired.user_name), (url, "n".into()));
    drop(app);

    server.lock().unwrap().down = false;
    let (app, _) = start(dir.path());
    assert_eq!(
        app.read(|s| s.account.clone()).unwrap().server_id,
        "srv"
    );
    until(&app, "home", |s| s.home().is_some());
    drop(app);
    server.lock().unwrap().down = true;
    let (app, _) = start(dir.path());
    assert!(app.read(|s| s.account.is_some()), "only asked for once");
    assert!(posts(&server, "/Users/AuthenticateByName").is_empty());
}

#[test]
fn artwork_of_downloads_is_kept_and_removed_with_them() {
    let (url, _server) = server();
    let dir = tempfile::tempdir().unwrap();
    let (app, _) = start(dir.path());
    sign_in(&app, &url);
    app.send(Msg::AddDownload {
        item_id: "m".into(),
    });
    let art = Artwork::new(dir.path().join("artwork"));
    until(&app, "job", |s| s.downloads.jobs.len() == 1);
    let poster = app.read(|s| s.item("m").unwrap().poster()).unwrap();
    wait("picture", || art.get(&poster));
    let id = app.read(|s| s.downloads.jobs[0].id.clone());
    app.send(Msg::Download(DownloadCmd::Delete(id)));
    wait("picture gone", || art.get(&poster).is_none().then_some(()));
}

#[test]
fn radarr_is_tested_saved_and_linked_to_jellyfin_items() {
    use jellyglass_app::arr::{Command, Service};
    const KEY: &str = "KEY-abcdef";
    let (url, server) = server();
    let dir = tempfile::tempdir().unwrap();
    let (app, _) = start(dir.path());
    sign_in(&app, &url);

    let save = |app: &App, service, key: &str| {
        app.send(Msg::SaveArr {
            service,
            url: url.clone(),
            api_key: Secret(key.into()),
        })
    };
    save(&app, Service::Sonarr, KEY);
    until(&app, "wrong app", |s| {
        s.requests.sonarr.test.error.is_some()
    });
    assert!(app.read(|s| s.requests.sonarr.config.is_none()));
    save(&app, Service::Radarr, KEY);
    until(&app, "radarr", |s| s.requests.radarr.config.is_some());

    app.send(Msg::LoadManaged {
        item_id: "m".into(),
    });
    until(
        &app,
        "managed",
        |s| matches!(s.requests.managed.get("m").and_then(|l| l.value.as_ref()), Some(Some(m)) if m.id() == Some(7)),
    );
    app.send(Msg::Arr(
        Service::Radarr,
        ArrAction::Command(Command::MoviesSearch(vec![7])),
    ));
    wait("command", || {
        (posts(&server, "/api/v3/command").len() == 1).then_some(())
    });

    assert!(!app.read(|s| format!("{s:?}")).contains(KEY));
    drop(app);
    let (app, _) = start(dir.path());
    assert!(app.read(|s| s.requests.radarr.config.is_some() && s.requests.sonarr.config.is_none()));
    save(&app, Service::Radarr, "");
    until(&app, "kept key", |s| s.requests.radarr.test.value.is_some());
}

/// Against `ci/fake_qbit.py`. Needs `python3`.
#[test]
fn qbittorrent_is_remembered_and_forgotten() {
    const PASSWORD: &str = "p&ss+w0rd %41";
    struct Fake(std::process::Child);
    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../../ci/fake_qbit.py");
    let mut fake = Fake(
        std::process::Command::new("python3")
            .arg(script)
            .arg(dir.path())
            .args(["0", "5.3"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut port = String::new();
    BufReader::new(fake.0.stdout.take().unwrap())
        .read_line(&mut port)
        .unwrap();
    let address = format!("127.0.0.1:{}", port.trim());
    let requests = |path: &str| {
        let log = std::fs::read_to_string(dir.path().join("qbit.jsonl")).unwrap();
        log.lines().filter(|l| l.contains(path)).count()
    };
    let secret = || std::fs::read_to_string(dir.path().join("secrets/qbittorrent")).ok();

    let (url, _server) = server();
    let (app, _) = start(dir.path());
    sign_in(&app, &url);
    let save = |app: &App, password: &str| {
        app.send(Msg::SaveQbit {
            url: address.clone(),
            username: "admin".into(),
            password: Secret(password.into()),
        })
    };
    save(&app, "wrong");
    until(&app, "refused", |s| s.qbit.test.error.is_some());
    assert!(app.read(|s| s.qbit.config.is_none() && s.account.is_some()) && secret().is_none());
    save(&app, PASSWORD);
    until(&app, "saved", |s| s.qbit.config.is_some());
    assert_eq!(requests("sync/maindata"), 0, "not on screen");
    app.send(Msg::SelectTab(Tab::Requests));
    until(&app, "torrents", |s| s.qbit.main.torrents.len() > 5);
    let seen = app.read(|s| s.qbit.main.rid);
    until(&app, "and their changes", |s| s.qbit.main.rid > seen);
    assert!(!app.read(|s| format!("{s:?}")).contains(PASSWORD));

    app.send(Msg::Hidden);
    until(&app, "hidden", |s| !s.visible && !s.qbit.sync.refreshing);
    let n = requests("sync/maindata");
    std::thread::sleep(Duration::from_millis(2600));
    assert_eq!(requests("sync/maindata"), n, "silent in the background");
    drop(app);

    // The next start goes on with the saved session.
    let logins = requests("auth/login");
    let (app, _) = start(dir.path());
    app.send(Msg::SelectTab(Tab::Requests));
    until(&app, "torrents again", |s| s.qbit.main.torrents.len() > 5);
    assert_eq!(requests("auth/login"), logins);
    // An expired session is replaced, also in the file.
    let before = secret().unwrap();
    std::fs::write(dir.path().join("qbit-expire"), "").unwrap();
    wait("new session stored", || {
        secret().filter(|s| *s != before && s.contains("QBT_SID_"))
    });
    assert_eq!(requests("auth/login"), logins + 1);

    let database = ["jellyglass.db", "jellyglass.db-wal"]
        .map(|f| std::fs::read(dir.path().join(f)).unwrap_or_default());
    for part in ["w0rd", "QBT_SID", "Neon.Harbor"] {
        let found = |d: &Vec<u8>| d.windows(part.len()).any(|w| w == part.as_bytes());
        assert!(!database.iter().any(found), "{part} is in the database");
    }
    app.send(Msg::ForgetQbit);
    wait("signed out", || {
        (requests("auth/logout") == 1 && secret().is_none()).then_some(())
    });
    drop(app);
    let (app, _) = start(dir.path());
    assert!(app.read(|s| s.qbit.config.is_none()));
}
