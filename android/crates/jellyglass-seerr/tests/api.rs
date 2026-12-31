//! Runs against an in-process mock server.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use jellyglass_seerr::*;
use serde_json::{json, Value};

const KEY: &str = "MTIzNDU2Nzg5MC1zZWVyci1rZXk=";

#[derive(Clone, Debug)]
struct Req {
    method: String,
    path: String,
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
            let path = target.split('?').next().unwrap_or_default();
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

fn client(url: &str, images: &str) -> Client {
    // Ignore any proxy configured on the machine running the tests.
    let agent: ureq::Agent = ureq::Agent::config_builder().proxy(None).build().into();
    Client::with_agent(Config::new(url, KEY).unwrap(), agent, images)
}

fn film(id: i64, status: Option<i64>) -> Value {
    let mut v = json!({"id": id, "mediaType": "movie", "title": format!("Film {id}"), "releaseDate": "2024-05-01", "posterPath": "/a.jpg"});
    if let Some(s) = status {
        v["mediaInfo"] = json!({ "status": s });
    }
    v
}

fn show(id: i64) -> Value {
    json!({"id": id, "mediaType": "tv", "name": format!("Show {id}"), "firstAirDate": "2023-01-01", "posterPath": "/../../x"})
}

#[test]
fn config_is_normalized_and_keeps_the_key_to_itself() {
    assert_eq!(normalize_url(" nas:5055/ ").unwrap(), "http://nas:5055");
    assert_eq!(normalize_url("https://u:p@h/seerr/api/v1/?a=1").unwrap(), "https://h/seerr");
    for bad in ["", "ftp://h", "two words"] {
        assert!(normalize_url(bad).is_none(), "{bad}");
    }
    let c = Config::new("h", KEY).unwrap();
    assert!(!format!("{c:?} {:?}", client("http://h", "")).contains(KEY));
    assert_eq!(Config::new("h", " ").unwrap_err().kind, ErrorKind::Config);
}

#[test]
fn rows_leave_out_people_and_mix_films_with_series() {
    let (url, log) = serve(|r| match r.path.as_str() {
        "/api/v1/discover/trending" => ok(json!({"results": [film(1, Some(5)), {"id": 7, "mediaType": "person", "name": "Somebody"}, show(2)]})),
        "/api/v1/discover/movies" => ok(json!({"results": [film(1, Some(2)), film(3, Some(3)), film(4, Some(6))]})),
        "/api/v1/discover/tv" => ok(json!({"results": [show(2)]})),
        _ => (500, "application/json", json!({"message": "Unable to retrieve upcoming."}).to_string()),
    });
    let c = client(&url, "");
    let trending = c.row(Row::Trending).unwrap();
    assert_eq!(trending.iter().map(|t| (t.kind, t.id)).collect::<Vec<_>>(), [(Kind::Movie, 1), (Kind::Tv, 2)]);
    assert_eq!((trending[0].year, trending[0].availability, trending[0].poster.as_deref()), (Some(2024), Availability::Available, Some("/a.jpg")));
    assert_eq!(trending[1].poster, None, "a path that leads elsewhere is dropped");
    let popular = c.row(Row::Popular).unwrap();
    assert_eq!(popular.iter().map(|t| t.id).collect::<Vec<_>>(), [1, 2, 3, 4]);
    assert_eq!(
        popular.iter().map(|t| t.availability).collect::<Vec<_>>(),
        [Availability::Pending, Availability::Missing, Availability::Processing, Availability::Missing]
    );
    let failed = c.row(Row::Upcoming).unwrap_err();
    assert_eq!((failed.kind, failed.message.as_str()), (ErrorKind::Refused, "Unable to retrieve upcoming."));
    assert!(log.lock().unwrap().iter().all(|r| r.method == "GET" && r.key.as_deref() == Some(KEY)));
}

#[test]
fn seasons_that_can_be_requested_are_the_ones_seerr_would_take() {
    let (url, _) = serve(|r| match r.path.as_str() {
        "/api/v1/settings/public" => ok(json!({"partialRequestsEnabled": true, "enableSpecialEpisodes": false})),
        "/api/v1/tv/2" => {
            let season = |n: i64, e: i64| json!({"seasonNumber": n, "episodeCount": e});
            ok(json!({"id": 2, "name": "Show", "genres": [{"name": "Drama"}],
                "seasons": [season(0, 3), season(1, 8), season(2, 8), season(3, 8), season(4, 8), season(5, 0)],
                "mediaInfo": {"status": 4,
                    "seasons": [{"seasonNumber": 1, "status": 5}, {"seasonNumber": 4, "status": 7}],
                    "requests": [
                        {"status": 1, "is4k": false, "seasons": [{"seasonNumber": 2, "status": 1}]},
                        {"status": 3, "is4k": false, "seasons": [{"seasonNumber": 3, "status": 3}]},
                        {"status": 2, "is4k": true, "seasons": [{"seasonNumber": 4, "status": 2}]}]}}))
        }
        "/api/v1/movie/9" => ok(json!({"id": 9, "title": "Film", "runtime": 101, "mediaInfo": {"status": 1, "requests": [{"status": 2}]}})),
        _ => (404, "text/html", "<html>".into()),
    });
    let c = client(&url, "");
    let d = c.details(Kind::Tv, 2).unwrap();
    let seasons: Vec<_> = d.seasons.iter().map(|s| (s.number, s.availability)).collect();
    assert_eq!(seasons, [(1, Availability::Available), (2, Availability::Pending), (3, Availability::Missing), (4, Availability::Missing)]);
    assert!(d.pick_seasons && d.requestable() && d.genres == ["Drama"]);
    let m = c.details(Kind::Movie, 9).unwrap();
    assert_eq!((m.title.availability, m.minutes, m.requestable()), (Availability::Processing, Some(101), false));
    assert_eq!(c.details(Kind::Movie, 1).unwrap_err().kind, ErrorKind::NotSeerr);
}

#[test]
fn requests_send_what_seerr_expects_and_explain_a_refusal() {
    let (url, log) = serve(|r| match r.body["mediaId"].as_i64() {
        Some(1) => (201, "application/json", json!({"id": 5, "status": 1}).to_string()),
        Some(2) => (201, "application/json", json!({"id": 6, "status": 2}).to_string()),
        Some(3) => (202, "application/json", json!({"message": "No seasons available to request"}).to_string()),
        Some(4) => (409, "application/json", json!({"message": "Request for this media already exists."}).to_string()),
        Some(5) => (403, "application/json", json!({"message": "Series Quota exceeded."}).to_string()),
        Some(6) => (403, "application/json", json!({"message": "invalid csrf token"}).to_string()),
        _ => (403, "application/json", json!({"status": 403, "error": "You do not have permission to access this endpoint"}).to_string()),
    });
    let c = client(&url, "");
    assert_eq!(c.request(Kind::Movie, 1, &Seasons::All), Ok(Requested::Waiting));
    assert_eq!(c.request(Kind::Tv, 2, &Seasons::Only(vec![3, 4])), Ok(Requested::Approved));
    let refused = |id, seasons| c.request(Kind::Tv, id, &seasons).unwrap_err();
    assert_eq!(refused(3, Seasons::All).message, "No seasons available to request");
    assert_eq!(refused(4, Seasons::All).message, "Request for this media already exists.");
    assert_eq!(refused(5, Seasons::All).message, "Series Quota exceeded.");
    assert_eq!(refused(6, Seasons::All).kind, ErrorKind::Csrf);
    assert_eq!(refused(7, Seasons::All).kind, ErrorKind::Auth);
    let log = log.lock().unwrap();
    assert_eq!((log[0].method.as_str(), log[0].path.as_str()), ("POST", "/api/v1/request"));
    assert_eq!(log[0].body, json!({"mediaType": "movie", "mediaId": 1, "is4k": false}));
    assert_eq!(log[1].body["seasons"], json!([3, 4]));
    assert_eq!(log[2].body["seasons"], json!("all"));
}

#[test]
fn testing_needs_the_key_and_posters_fall_back_to_tmdb_without_it() {
    let (url, log) = serve(|r| match r.path.as_str() {
        "/api/v1/status" => ok(json!({"version": "3.1.0"})),
        "/api/v1/auth/me" => ok(json!({"id": 1, "displayName": "admin"})),
        _ => (404, "application/json", json!({"message": "Image caching is disabled."}).to_string()),
    });
    let (tmdb, at_tmdb) = serve(|_| (200, "image/jpeg", "jpg".into()));
    let c = client(&url, &tmdb);
    assert_eq!(c.test(), Ok(Connected { version: "3.1.0".into(), user: "admin".into() }));
    assert_eq!(c.poster("/a.jpg").unwrap(), b"jpg");
    assert!(c.poster("/../x").is_err());
    assert_eq!(log.lock().unwrap().last().unwrap().path, "/imageproxy/tmdb/t/p/w342/a.jpg");
    assert_eq!(log.lock().unwrap().last().unwrap().key, None);
    let at_tmdb = at_tmdb.lock().unwrap();
    assert_eq!((at_tmdb[0].path.as_str(), at_tmdb[0].key.as_deref()), ("/t/p/w342/a.jpg", None));
}
