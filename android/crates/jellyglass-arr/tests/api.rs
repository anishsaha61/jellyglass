//! Runs against an in-process mock server; no external files or services.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use jellyglass_arr::*;
use serde_json::{json, Value};

const KEY: &str = "0123456789abcdef0123456789abcdef";

#[derive(Clone, Debug)]
struct Req {
    method: String,
    path: String,
    query: String,
    key: Option<String>,
    body: Value,
}

type Log = Arc<Mutex<Vec<Req>>>;

/// Serves `handler(req) -> (status, content type, body)` on a free port until the test process exits.
fn serve(handler: impl Fn(&Req) -> (u16, &'static str, String) + Send + 'static) -> (String, Log) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let log: Log = Arc::default();
    let seen = log.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                continue;
            }
            let mut parts = line.split_whitespace();
            let method = parts.next().unwrap_or_default().to_string();
            let target = parts.next().unwrap_or_default().to_string();
            let (path, query) = target.split_once('?').unwrap_or((&target, ""));
            let (mut len, mut key) = (0, None);
            loop {
                let mut h = String::new();
                reader.read_line(&mut h).unwrap();
                let Some((name, value)) = h.trim().split_once(':') else {
                    break;
                };
                match name.to_ascii_lowercase().as_str() {
                    "content-length" => len = value.trim().parse().unwrap(),
                    "x-api-key" => key = Some(value.trim().to_string()),
                    _ => {}
                }
            }
            let mut body = vec![0; len];
            reader.read_exact(&mut body).unwrap();
            let req = Req {
                method,
                path: path.to_string(),
                query: query.to_string(),
                key,
                body: serde_json::from_slice(&body).unwrap_or(Value::Null),
            };
            seen.lock().unwrap().push(req.clone());
            let (status, ctype, out) = handler(&req);
            let extra = if status == 302 {
                "Location: http://127.0.0.1:1/\r\n"
            } else {
                ""
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{out}",
                out.len()
            );
        }
    });
    (url, log)
}

fn ok(v: Value) -> (u16, &'static str, String) {
    (200, "application/json", v.to_string())
}

fn client(service: Service, url: &str) -> ArrClient {
    let config = ArrConfig::new(service, url, KEY).unwrap();
    // Ignore any proxy configured on the machine running the tests.
    let agent: ureq::Agent = ureq::Agent::config_builder().proxy(None).build().into();
    ArrClient::with_agent(service, config, agent)
}

fn param(req: &Req, name: &str) -> Option<String> {
    req.query
        .split('&')
        .filter_map(|p| p.split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_string())
}

#[test]
fn urls_and_redaction() {
    let n = |s| normalize_url(s);
    assert_eq!(
        n("192.168.1.5:7878/").as_deref(),
        Some("http://192.168.1.5:7878")
    );
    assert_eq!(
        n("https://host/radarr/api/v3/").as_deref(),
        Some("https://host/radarr")
    );
    assert_eq!(
        n("https://u:pw@host/api?apikey=x").as_deref(),
        Some("https://host")
    );
    assert_eq!(n("ftp://host"), None);
    assert_eq!(n("  "), None);
    assert_eq!(
        redact("a?APIKEY=abc&x=1 SECRETKEY", &["SECRETKEY"]),
        "a?APIKEY=***&x=1 ***"
    );
    let c = client(Service::Radarr, "http://127.0.0.1:1");
    assert!(!c.config().is_encrypted());
    assert!(client(Service::Radarr, "https://host")
        .config()
        .is_encrypted());
    assert!(!format!("{c:?} {:?}", c.config()).contains(KEY));
    assert!(ArrConfig::new(Service::Radarr, "host", "bad\nkey").is_err());
}

#[test]
fn key_is_header_only_and_errors_are_classified() {
    let (url, log) = serve(|r| match r.path.as_str() {
        "/api/v3/system/status" => ok(json!({"appName": "Sonarr", "version": "4.0"})),
        "/api/v3/qualityprofile" => (401, "text/plain", String::new()),
        "/api/v3/rootfolder" => (
            500,
            "application/json",
            json!({"message": format!("boom {KEY}")}).to_string(),
        ),
        "/api/v3/calendar" => (200, "text/html", "<!doctype html>".into()),
        "/api/v3/episode" => (302, "text/plain", String::new()),
        _ => (404, "text/plain", String::new()),
    });
    let c = client(Service::Sonarr, &url);
    let t = c.test_connection().unwrap();
    assert!(!t.wrong_app);
    assert!(
        client(Service::Radarr, &url)
            .test_connection()
            .unwrap()
            .wrong_app
    );

    assert_eq!(c.quality_profiles().unwrap_err().kind, ErrorKind::Auth);
    let e = c.root_folders().unwrap_err();
    assert_eq!((e.kind, e.status), (ErrorKind::Http, Some(500)));
    assert!(!format!("{e:?} {e} {:?}", e.explain()).contains(KEY));
    assert_eq!(
        c.upcoming(chrono::Utc::now()).unwrap_err().kind,
        ErrorKind::BadResponse
    );
    assert_eq!(c.episodes(1).unwrap_err().kind, ErrorKind::BadResponse);
    assert_eq!(c.queue().unwrap_err().kind, ErrorKind::NotFound);
    assert_eq!(
        client(Service::Sonarr, "http://127.0.0.1:1")
            .system_status()
            .unwrap_err()
            .kind,
        ErrorKind::Network
    );
    assert_eq!(c.lookup_movies("x").unwrap_err().kind, ErrorKind::Config);

    for r in log.lock().unwrap().iter() {
        assert_eq!(r.key.as_deref(), Some(KEY));
        assert!(!r.query.contains(KEY) && !r.query.to_lowercase().contains("apikey"));
    }
}

#[test]
fn search_and_add_series() {
    let (url, log) = serve(|r| {
        match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/api/v3/series/lookup") => ok(json!([{
            "id": 0, "title": "Glass Planet", "tvdbId": 9,
            "seasons": [{"seasonNumber": 2}, {"seasonNumber": 0}, {"seasonNumber": 1}],
            "images": [{"coverType": "poster", "url": "/MediaCover/9/poster.jpg", "remoteUrl": "https://cdn.example/p.jpg"}]
        }])),
        ("POST", "/api/v3/series") if r.body["tvdbId"] == 9 => (201, "application/json", {
            let mut b = r.body.clone();
            b["id"] = json!(5);
            b.to_string()
        }),
        _ => (400, "application/json", json!([{"errorMessage": "This movie has already been added", "errorCode": "MovieExistsValidator"}]).to_string()),
    }
    });
    let c = client(Service::Sonarr, &url);
    let found = c.lookup_series("glass & planet").unwrap().remove(0);
    assert_eq!(found.id, None);
    let poster = c.image_source(&found.images, "poster").unwrap();
    assert!(!poster.authenticated);
    let options = AddSeriesOptions {
        quality_profile_id: 4,
        root_folder_path: "/tv".into(),
        monitored: true,
        monitor: Monitor::LatestSeason,
        series_type: "standard".into(),
        season_folder: true,
        search: true,
    };
    assert_eq!(c.add_series(&found, &options).unwrap().id, Some(5));
    {
        let log = log.lock().unwrap();
        assert!(log[0].query.contains("term=glass+%26+planet"));
        let body = &log[1].body;
        assert!(body.get("id").is_none());
        assert_eq!(body["languageProfileId"], 1);
        assert_eq!(body["addOptions"]["monitor"], "latestSeason");
        assert_eq!(body["addOptions"]["searchForMissingEpisodes"], true);
        assert_eq!(
            body["seasons"],
            json!([{"seasonNumber":0,"monitored":false},{"seasonNumber":1,"monitored":false},{"seasonNumber":2,"monitored":true}])
        );
    }
    let movie = parse_movie(&json!({"title": "Glass", "tmdbId": 1})).unwrap();
    let add = AddMovieOptions {
        quality_profile_id: 1,
        root_folder_path: "/m".into(),
        monitored: true,
        minimum_availability: "released".into(),
        search: true,
    };
    let e = client(Service::Radarr, &url)
        .add_movie(&movie, &add)
        .unwrap_err();
    assert_eq!(e.kind, ErrorKind::Exists);
}

#[test]
fn queue_uses_series_names_even_without_embedded_series() {
    let (url, _) = serve(|r| match r.path.as_str() {
        "/api/v3/queue" => ok(json!({"totalRecords": 4, "records": [
            {"id": 1, "seriesId": 7, "title": "Orbital.Station.S01E03.1080p", "size": 100, "sizeleft": 25,
             "status": "downloading", "episode": {"seasonNumber": 1, "episodeNumber": 3, "title": "Undertow"}},
            {"id": 2, "seriesId": 7, "title": "Orbital.Station.S01E01E02.1080p", "status": "completed",
             "trackedDownloadState": "importPending", "episode": {"seasonNumber": 1, "episodeNumber": 1}},
            {"id": 3, "seriesId": 7, "title": "Orbital.Station.S02.1080p", "status": "paused"},
            {"id": 4, "seriesId": 99, "title": "Unknown.Show.S04E01", "status": "warning",
             "statusMessages": [{"title": "t", "messages": ["stalled"]}]}
        ]})),
        "/api/v3/series" => ok(json!([{"id": 7, "title": "Orbital Station"}])),
        _ => (404, "text/plain", String::new()),
    });
    let q = client(Service::Sonarr, &url).queue().unwrap();
    let rows: Vec<_> = q
        .items
        .iter()
        .map(|i| (i.title.as_str(), i.episode_label.as_deref().unwrap()))
        .collect();
    assert_eq!(
        rows,
        [
            ("Orbital Station", "S01E03 · Undertow"),
            ("Orbital Station", "S01E01-E02"),
            ("Orbital Station", "Season 2"),
            ("Unknown Show", "Season 4"),
        ]
    );
    assert_eq!(q.items[0].progress, Some(0.75));
    assert_eq!(q.items[1].state, QueueState::Importing);
    assert_eq!(q.items[3].state, QueueState::Warning);
    assert_eq!(q.items[3].messages, ["stalled"]);
}

#[test]
fn missing_groups_one_entry_per_series_across_pages() {
    // 600 episodes: series 1 and 2 interleaved, so both span all three pages.
    let (url, log) = serve(|r| match r.path.as_str() {
        "/api/v3/wanted/missing" => {
            let page: usize = param(r, "page").unwrap().parse().unwrap();
            let size: usize = param(r, "pageSize").unwrap().parse().unwrap();
            let records: Vec<Value> = ((page - 1) * size..(page * size).min(600))
                .map(|i| json!({"id": i + 1, "seriesId": 1 + i % 2, "seasonNumber": 1, "episodeNumber": i / 2 + 1,
                    "series": {"id": 1 + i % 2, "title": format!("Show {}", 1 + i % 2)}}))
                .collect();
            ok(json!({"totalRecords": 600, "records": records}))
        }
        _ => (404, "text/plain", String::new()),
    });
    let m = client(Service::Sonarr, &url).missing().unwrap();
    assert_eq!(
        (m.total, m.truncated, log.lock().unwrap().len()),
        (2, false, 3)
    );
    assert_eq!(m.items[0].title, "Show 1");
    assert_eq!(m.items[0].episodes.len(), 300);
    assert_eq!(m.items[0].subtitle, "300 missing · S01E01-E300");
}

#[test]
fn missing_stops_at_the_page_cap() {
    let (url, log) = serve(|r| {
        let page: usize = param(r, "page").unwrap().parse().unwrap();
        let records: Vec<Value> = (0..250)
            .map(|i| json!({"id": page * 1000 + i, "seriesId": 1, "series": {"title": "Long"}}))
            .collect();
        ok(json!({"totalRecords": 9999, "records": records}))
    });
    let m = client(Service::Sonarr, &url).missing().unwrap();
    assert!(m.truncated);
    assert_eq!(log.lock().unwrap().len(), MISSING_MAX_PAGES);
    assert_eq!(m.items[0].episodes.len(), 2000);
}

#[test]
fn radarr_missing_falls_back_and_calendar_splits_events() {
    let now = chrono::Utc::now().to_rfc3339();
    let (url, _) = serve(move |r| match r.path.as_str() {
        "/api/v3/movie" => ok(json!([
            {"id": 1, "title": "Gone", "year": 2009, "status": "released", "monitored": true, "hasFile": false},
            {"id": 2, "title": "Have", "monitored": true, "hasFile": true},
            {"id": 3, "title": "Soon", "monitored": true, "hasFile": false, "isAvailable": false}
        ])),
        "/api/v3/calendar" => ok(
            json!([{"id": 1, "title": "Gone", "year": 2009, "inCinemas": "2000-01-01", "digitalRelease": now.clone()}]),
        ),
        _ => (
            404,
            "application/json",
            json!({"message": "NotFound"}).to_string(),
        ),
    });
    let c = client(Service::Radarr, &url);
    let m = c.missing().unwrap();
    assert_eq!(m.total, 1);
    assert_eq!(m.items[0].subtitle, "2009 · Released");
    let cal = c.upcoming(chrono::Utc::now()).unwrap();
    assert_eq!(cal.len(), 1);
    assert_eq!(cal[0].subtitle, "Digital release · 2009");
}

#[test]
fn interactive_search_grab_and_manage() {
    let (url, log) = serve(|r| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/api/v3/release") => ok(json!([
            {"guid": "a", "indexerId": 2, "title": "X.S01.720p", "protocol": "torrent", "seeders": 1},
            {"guid": "b", "indexerId": 3, "title": "X.S01.4K", "protocol": "usenet", "rejections": ["too big"]}
        ])),
        ("POST", "/api/v3/release") if r.body["guid"] == "b" => (
            400,
            "application/json",
            json!([{"errorMessage": "client down"}]).to_string(),
        ),
        ("PUT", _) => (202, "application/json", r.body.to_string()),
        _ => ok(json!({})),
    });
    let c = client(Service::Sonarr, &url);
    let list = c
        .releases(ReleaseTarget::Season {
            series_id: 7,
            season_number: 1,
        })
        .unwrap();
    assert_eq!(
        (list[0].resolution, list[1].resolution),
        (Some(720), Some(2160))
    );
    let filters = releases::Filters {
        hide_rejected: true,
        ..Default::default()
    };
    assert_eq!(
        releases::visible(&list, &filters, releases::SortKey::Best).len(),
        1
    );
    assert!(releases::needs_confirm(&list[1]));
    c.grab(&list[0]).unwrap();
    assert_eq!(
        c.grab(&list[1]).unwrap_err().explain_grab(),
        "Sonarr refused it: client down"
    );

    let series = parse_series(&json!({"id": 7, "title": "X", "keep": "me", "seasons": [{"seasonNumber": 1, "monitored": true, "x": 1}]})).unwrap();
    let updated = c.set_season_monitored(&series, 1, false).unwrap();
    assert!(!updated.seasons[0].monitored);
    c.delete_media(7, true).unwrap();
    c.remove_from_queue(3, true, false).unwrap();
    c.command(&Command::EpisodeSearch(vec![1, 2])).unwrap();
    c.command(&Command::MissingEpisodeSearch).unwrap();

    let log = log.lock().unwrap();
    let find = |m: &str, p: &str| log.iter().find(|r| r.method == m && r.path == p).unwrap();
    assert_eq!(log[0].query, "seriesId=7&seasonNumber=1");
    assert_eq!(log[1].body, json!({"guid": "a", "indexerId": 2}));
    let put = &find("PUT", "/api/v3/series/7").body;
    assert_eq!(
        (&put["keep"], &put["seasons"][0]["x"]),
        (&json!("me"), &json!(1))
    );
    assert!(find("DELETE", "/api/v3/series/7")
        .query
        .starts_with("deleteFiles=true"));
    assert_eq!(
        find("DELETE", "/api/v3/queue/3").query,
        "removeFromClient=true&blocklist=false"
    );
    assert_eq!(
        find("POST", "/api/v3/command").body,
        json!({"name": "EpisodeSearch", "episodeIds": [1, 2]})
    );
}

#[test]
fn images_send_the_key_only_to_the_configured_server() {
    let (url, log) = serve(|_| (200, "image/jpeg", "img".into()));
    let (other, other_log) = serve(|_| (200, "image/jpeg", "img".into()));
    let c = client(Service::Radarr, &format!("{url}/radarr"));
    let images = vec![Image {
        cover_type: "poster".into(),
        url: Some("/MediaCover/1/poster.jpg?lastWrite=1".into()),
        remote_url: None,
    }];
    let local = c.image_source(&images, "poster").unwrap();
    assert_eq!(
        local.url,
        format!("{url}/radarr/MediaCover/1/poster.jpg?lastWrite=1")
    );
    assert!(local.authenticated);
    c.fetch_image(&local).unwrap();
    let forged = ImageSource {
        url: format!("{other}/p.jpg"),
        authenticated: true,
    };
    c.fetch_image(&forged).unwrap();
    assert_eq!(log.lock().unwrap()[0].key.as_deref(), Some(KEY));
    assert_eq!(other_log.lock().unwrap()[0].key, None);
}

#[test]
fn action_lock() {
    let mut lock = ActionLock::default();
    assert!(lock.begin("a"));
    assert!(!lock.begin("a"));
    lock.failed("a", "no");
    assert!(lock.begin("a"));
    lock.succeeded("a");
    assert!(!lock.begin("a"));
    assert_eq!(format::time_left("1.02:03:04"), "1d 2h");
    assert_eq!(format::time_left("00:12:34"), "12m");
    assert_eq!(format::bytes(1536), "1.5 KB");
    assert_eq!(format::age(3000.0), "2 d");
}
