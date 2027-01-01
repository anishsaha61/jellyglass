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
    assert_eq!(c.picture("/a.jpg", Picture::Poster).unwrap(), b"jpg");
    assert!(c.picture("/../x", Picture::Face).is_err());
    assert_eq!(log.lock().unwrap().last().unwrap().path, "/imageproxy/tmdb/t/p/w342/a.jpg");
    assert_eq!(log.lock().unwrap().last().unwrap().key, None);
    let at_tmdb = at_tmdb.lock().unwrap();
    assert_eq!((at_tmdb[0].path.as_str(), at_tmdb[0].key.as_deref()), ("/t/p/w342/a.jpg", None));
}

#[test]
fn a_titles_page_takes_what_there_is_and_leaves_out_the_rest() {
    let (url, _) = serve(|r| match r.path.as_str() {
        "/api/v1/settings/public" => ok(json!({"discoverRegion": "IN"})),
        "/api/v1/movie/1" => ok(json!({"id": 1, "title": "Film", "tagline": "Go.", "backdropPath": "/b.jpg",
            "releaseDate": "2024-05-01", "status": "Released", "runtime": 101, "voteAverage": 7.84, "voteCount": 12,
            "originalLanguage": "fr", "spokenLanguages": [{"iso_639_1": "fr", "english_name": "French", "name": "Fran\u{e7}ais"}],
            "budget": 5000000, "revenue": 0,
            "releases": {"results": [{"iso_3166_1": "US", "release_dates": [{"certification": "R"}]},
                {"iso_3166_1": "IN", "release_dates": [{"certification": ""}, {"certification": "UA"}]}]},
            "productionCompanies": [{"name": "Studio"}], "keywords": [{"name": "sea"}],
            "collection": {"id": 10, "name": "Films"},
            "relatedVideos": [
                {"site": "YouTube", "type": "Clip", "key": "clip", "size": 1080},
                {"site": "YouTube", "type": "Trailer", "key": "x&evil=1", "size": 2160},
                {"site": "YouTube", "type": "Trailer", "key": "good_-1", "size": 1080, "url": "https://elsewhere/x"}],
            "credits": {"cast": [{"name": "A", "character": "B", "profilePath": "/a.jpg"}, {"name": "C", "profilePath": "https://x/y"}],
                "crew": [{"job": "Director", "name": "D"}, {"job": "Writer", "name": "W"}, {"job": "Screenplay", "name": "W"}, {"job": "Editor", "name": "E"}]}})),
        "/api/v1/tv/2" => ok(json!({"id": 2, "name": "Show", "createdBy": [{"name": "Maker"}], "networks": [{"name": "Net"}],
            "episodeRunTime": [45], "firstAirDate": "2023-01-01", "lastAirDate": "2024-02-02",
            "nextEpisodeToAir": {"airDate": "2027-01-09"},
            "contentRatings": {"results": [{"iso_3166_1": "DE", "rating": "12"}, {"iso_3166_1": "US", "rating": "TV-14"}]}})),
        "/api/v1/movie/3" => ok(json!({"id": 3, "title": "Bare"})),
        "/api/v1/movie/1/ratingscombined" => ok(json!({"rt": {"criticsScore": 91, "audienceScore": 80}, "imdb": {"criticsScore": 7.9}})),
        "/api/v1/movie/3/ratings" => ok(json!({"criticsScore": 40})),
        "/api/v1/movie/1/recommendations" => ok(json!({"results": [film(4, Some(5))]})),
        "/api/v1/tv/2/similar" => ok(json!({"results": [show(5)]})),
        "/api/v1/collection/10" => ok(json!({"id": 10, "name": "Films", "parts": [film(1, None), film(6, Some(2))]})),
        _ => (404, "application/json", json!({"message": "Rotten Tomatoes ratings not found."}).to_string()),
    });
    let c = client(&url, "");
    let a = c.details(Kind::Movie, 1).unwrap().about;
    assert_eq!((a.tagline.as_deref(), a.backdrop.as_deref(), a.certification.as_deref()), (Some("Go."), Some("/b.jpg"), Some("UA")));
    assert_eq!((a.released.as_deref(), a.status.as_deref(), a.language.as_deref()), (Some("2024-05-01"), Some("Released"), Some("French")));
    assert_eq!((a.score, a.votes, a.budget, a.revenue), (Some(78), 12, Some(5_000_000), None));
    assert_eq!((a.directors, a.writers, a.studios, a.keywords), (vec!["D".to_owned()], vec!["W".to_owned()], vec!["Studio".to_owned()], vec!["sea".to_owned()]));
    assert_eq!(a.cast.iter().map(|p| (p.name.as_str(), p.photo.as_deref())).collect::<Vec<_>>(), [("A", Some("/a.jpg")), ("C", None)]);
    assert_eq!(a.trailer.as_deref(), Some("https://www.youtube.com/watch?v=good_-1"));
    assert_eq!(a.collection, Some((10, "Films".to_owned())));

    let d = c.details(Kind::Tv, 2).unwrap();
    assert_eq!(d.minutes, Some(45));
    assert_eq!((d.about.certification.as_deref(), d.about.next_episode.as_deref()), (Some("TV-14"), Some("2027-01-09")));
    assert_eq!((d.about.creators, d.about.networks), (vec!["Maker".to_owned()], vec!["Net".to_owned()]));

    assert_eq!(c.details(Kind::Movie, 3).unwrap().about, About::default());

    assert_eq!(c.ratings(Kind::Movie, 1), Ok(Ratings { critics: Some(91), audience: Some(80), imdb: Some(79) }));
    assert_eq!(c.ratings(Kind::Movie, 3), Ok(Ratings { critics: Some(40), audience: None, imdb: None }), "older servers");
    assert!(c.ratings(Kind::Tv, 2).is_err());
    assert_eq!(c.recommendations(Kind::Movie, 1).unwrap()[0].id, 4);
    assert_eq!(c.similar(Kind::Tv, 2).unwrap()[0].id, 5);
    assert!(c.recommendations(Kind::Tv, 2).is_err());
    let films = c.collection(10).unwrap();
    assert_eq!((films.name.as_str(), films.parts.len(), films.parts[1].availability), ("Films", 2, Availability::Pending));
}
