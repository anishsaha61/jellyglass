//! End-to-end over real sockets against a tiny canned Jellyfin.

use jellyglass_core::{models::ImageRef, playback::*, session::Session, *};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
};

#[derive(Clone, Debug)]
struct Req {
    line: String,
    auth: String,
    body: String,
}

type Log = Arc<Mutex<Vec<Req>>>;

fn serve(routes: &'static [(&'static str, u16, &'static str)]) -> (String, Log) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let log = Log::default();
    let seen = log.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let seen = seen.clone();
            std::thread::spawn(move || {
                let mut r = BufReader::new(stream.try_clone().unwrap());
                let mut w = stream;
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                let (mut len, mut auth) = (0usize, String::new());
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap() == 0 || h.trim().is_empty() {
                        break;
                    }
                    // Something that is not HTTP (the https probe): just hang up.
                    let Some((k, v)) = h.split_once(':') else { return };
                    match k.to_ascii_lowercase().as_str() {
                        "content-length" => len = v.trim().parse().unwrap(),
                        "authorization" => auth = v.trim().into(),
                        _ => {}
                    }
                }
                let mut body = vec![0; len];
                r.read_exact(&mut body).unwrap();
                let line = line.trim().trim_end_matches(" HTTP/1.1").to_string();
                let path = line.split('?').next().unwrap().to_string();
                let (status, text) = routes.iter().find(|r| r.0 == path).map(|r| (r.1, r.2)).unwrap_or((404, "nope"));
                seen.lock().unwrap().push(Req { line, auth, body: String::from_utf8(body).unwrap() });
                let _ = write!(w, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}", text.len());
            });
        }
    });
    (base, log)
}

fn client() -> Client {
    Client::new(DeviceInfo { name: "Test \"phone\" é".into(), id: "dev1".into(), version: "0.1".into() })
}

fn signed_in(base: &str) -> Client {
    client().with_session(Session { server_url: base.into(), server_name: "S".into(), user_id: "u1".into(), user_name: "demo".into(), token: "tok".into() })
}

#[test]
fn login_and_session_headers() {
    let (base, log) = serve(&[
        ("GET /System/Info/Public", 200, r#"{"Id":"s","ServerName":"Home","Version":"12.4.0"}"#),
        ("POST /Users/AuthenticateByName", 200, r#"{"User":{"Id":"u1","Name":"demo"},"AccessToken":"tok","ServerId":"s"}"#),
    ]);
    let (found, info) = client().discover(&base).unwrap();
    assert_eq!((found.as_str(), info.server_name.as_str()), (base.as_str(), "Home"));
    let s = client().login(&found, &info.server_name, "demo", "p\"w").unwrap();
    assert_eq!((s.token.as_str(), s.user_id.as_str()), ("tok", "u1"));
    let login = log.lock().unwrap().last().unwrap().clone();
    let sent: serde_json::Value = serde_json::from_str(&login.body).unwrap();
    assert_eq!(sent, serde_json::json!({"Username": "demo", "Pw": "p\"w"}));
    assert!(login.auth.starts_with("MediaBrowser Client=\"Jellyglass%20Android\", Device=\"Test%20%22phone%22%20%C3%A9\""), "{}", login.auth);
    assert!(!login.auth.contains("Token"));
}

#[test]
fn errors_are_told_apart() {
    let (base, _) = serve(&[("GET /System/Info/Public", 200, "<html>router</html>"), ("POST /Users/AuthenticateByName", 401, ""), ("GET /UserViews", 500, "")]);
    assert!(matches!(client().discover(&base), Err(Error::Decode(_))));
    assert_eq!(client().login(&base, "", "a", "b").unwrap_err(), Error::Unauthorized);
    assert!(matches!(signed_in(&base).libraries(), Err(Error::Http { status: 500, .. })));
    assert!(matches!(client().discover("http://127.0.0.1:1"), Err(Error::Network(_))));
    assert_eq!(client().libraries().unwrap_err(), Error::Unauthorized);
}

#[test]
fn paging_query_and_library_filter() {
    let (base, log) = serve(&[
        ("GET /UserViews", 200, r#"{"Items":[{"Id":"1","Name":"Movies","CollectionType":"movies"},{"Id":"2","Name":"Music","CollectionType":"music"}]}"#),
        ("GET /Items", 200, r#"{"Items":[{"Id":"x","Name":"X","Type":"Movie"}],"TotalRecordCount":61,"StartIndex":60}"#),
    ]);
    let c = signed_in(&base);
    assert_eq!(c.libraries().unwrap().len(), 1);
    let p = c.items(&ItemsQuery { parent_id: Some("1".into()), types: "Movie", sort_by: "SortName", start: 60, limit: 60, ..Default::default() }).unwrap();
    assert_eq!((p.total_record_count, p.items.len()), (61, 1));
    let req = log.lock().unwrap().last().unwrap().clone();
    for part in ["parentId=1", "startIndex=60", "limit=60", "includeItemTypes=Movie", "sortBy=SortName", "userId=u1"] {
        assert!(req.line.contains(part), "{part} missing in {}", req.line);
    }
    assert!(req.auth.contains("Token=\"tok\""));
}

fn ready(c: &Client, id: &str, opts: PlayOptions) -> (Playback, PlayRequest) {
    match prepare(c, &Decoders::default(), id, opts).unwrap() {
        Prepared::Ready(r) => *r,
        Prepared::AskForVideoConversion => panic!("asked"),
    }
}

const ITEM: &str = r#"{"Id":"m1","Name":"Pilot","Type":"Episode","SeriesName":"Show","ParentIndexNumber":1,"IndexNumber":2,"UserData":{"PlaybackPositionTicks":900000000},"MediaSources":[{"Id":"src"}]}"#;

#[test]
fn direct_play_request_and_reports() {
    let (base, log) = serve(&[
        ("GET /Items/m1", 200, ITEM),
        (
            "POST /Items/m1/PlaybackInfo",
            200,
            r#"{"PlaySessionId":"ps","MediaSources":[{"Id":"src","SupportsDirectPlay":true,"DefaultAudioStreamIndex":2,"DefaultSubtitleStreamIndex":-1,"MediaStreams":[
              {"Type":"Video","Index":0},{"Type":"Audio","Index":1,"Language":"eng","DisplayTitle":"English"},{"Type":"Audio","Index":2,"Language":"hin","DisplayTitle":"Hindi"},
              {"Type":"Subtitle","Index":3,"Codec":"PGSSUB"},{"Type":"Subtitle","Index":4,"IsExternal":true,"IsTextSubtitleStream":true,"DisplayTitle":"English SRT"}]}]}"#,
        ),
        ("POST /Sessions/Playing", 204, ""),
        ("POST /Sessions/Playing/Progress", 204, ""),
        ("POST /Sessions/Playing/Stopped", 204, ""),
    ]);
    let c = signed_in(&base);
    let (pb, req) = ready(&c, "m1", PlayOptions::default());
    // An old server, or one without a segment provider: no reason not to play.
    assert!(req.segments.is_empty() && req.chapters.is_empty() && req.trickplay.is_none());
    assert_eq!((req.details.method.as_str(), req.audio[0].details.as_str()), ("Direct play", "ENG"));
    assert_eq!(req.url, format!("{base}/Videos/m1/stream?static=true&mediaSourceId=src&playSessionId=ps"));
    assert!(!req.url.contains("tok") && req.authorization.contains("tok"));
    assert_eq!((req.start_ms, req.transcoding, req.audio_index, req.subtitle_index), (90_000, false, Some(2), None));
    assert_eq!((req.title.as_str(), req.subtitle.as_str()), ("Show", "S1:E2 · Pilot"));
    assert_eq!((req.audio.len(), req.embedded_subtitles.len(), req.external_subtitles.len()), (2, 1, 1));
    assert_eq!(req.external_subtitles[0].url, format!("{base}/Videos/m1/src/Subtitles/4/0/Stream.vtt"));

    for (kind, path) in [(Report::Start, "POST /Sessions/Playing"), (Report::Progress, "POST /Sessions/Playing/Progress"), (Report::Stop, "POST /Sessions/Playing/Stopped")] {
        report(&c, &pb, kind, PlayerState { position_ms: 1234, paused: true, audio_index: Some(2), subtitle_index: None }).unwrap();
        let r = log.lock().unwrap().last().unwrap().clone();
        assert_eq!(r.line, path);
        let b: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!((b["PositionTicks"].as_i64(), b["PlaySessionId"].as_str(), b["PlayMethod"].as_str()), (Some(12_340_000), Some("ps"), Some("DirectPlay")));
    }
}

#[test]
fn transcode_fallback_uses_the_servers_url() {
    let (base, log) = serve(&[
        ("GET /Items/m1", 200, ITEM),
        ("POST /Items/m1/PlaybackInfo", 200, r#"{"PlaySessionId":"ps","MediaSources":[{"Id":"src","SupportsDirectPlay":true,"SupportsTranscoding":true,"TranscodingUrl":"/videos/m1/master.m3u8?x=1&ApiKey=k","MediaStreams":[{"Type":"Audio","Index":1}]}]}"#),
    ]);
    let opts = PlayOptions { start_ms: Some(5000), conversion: Conversion::Audio, audio_index: Some(1), ..Default::default() };
    let (pb, req) = ready(&signed_in(&base), "m1", opts);
    assert!(pb.transcoding && req.transcoding);
    assert_eq!(req.url, format!("{base}/videos/m1/master.m3u8?x=1&ApiKey=k"));
    let sent = log.lock().unwrap().iter().find(|r| r.line.starts_with("POST")).unwrap().body.clone();
    let sent: serde_json::Value = serde_json::from_str(&sent).unwrap();
    assert_eq!((sent["EnableDirectPlay"].as_bool(), sent["AudioStreamIndex"].as_i64(), sent["StartTimeTicks"].as_i64()), (Some(false), Some(1), Some(50_000_000)));
}

#[test]
fn extras_for_the_player_carry_no_token() {
    const FILM: &str = r#"{"Id":"m1","Name":"Film","Type":"Movie","MediaSources":[{"Id":"src"}],"Chapters":[{"StartPositionTicks":0,"Name":"One"},{"StartPositionTicks":300000000,"Name":"Two"}],
      "Trickplay":{"src":{"320":{"Width":320,"Height":180,"TileWidth":10,"TileHeight":10,"ThumbnailCount":18,"Interval":10000}}}}"#;
    let (base, log) = serve(&[
        ("GET /Items/m1", 200, FILM),
        ("GET /MediaSegments/m1", 200, r#"{"Items":[{"Type":"Intro","StartTicks":50000000,"EndTicks":200000000}]}"#),
        ("POST /Items/m1/PlaybackInfo", 200, r#"{"MediaSources":[{"Id":"src","Container":"mkv","TranscodingUrl":"/videos/m1/master.m3u8?ApiKey=tok&TranscodeReasons=AudioCodecNotSupported"}]}"#),
    ]);
    let (_, req) = ready(&signed_in(&base), "m1", PlayOptions::default());
    assert_eq!((req.segments[0].kind.as_str(), req.segments[0].end_ms, req.chapters[1].start_ms), ("intro", 20_000, 30_000));
    assert_eq!(req.details.why, "audio codec not supported");
    assert!(log.lock().unwrap().iter().any(|r| r.line.starts_with("GET /MediaSegments/m1") && r.auth.contains("Token=\"tok\"")));
    let mut json = serde_json::to_value(&req).unwrap();
    for with_token in ["url", "authorization"] {
        assert!(json.as_object_mut().unwrap().remove(with_token).unwrap().to_string().contains("tok"));
    }
    assert!(!json.to_string().contains("tok"), "{json}");
}

#[test]
fn video_conversion_needs_consent() {
    let (base, _) = serve(&[
        ("GET /Items/m1", 200, ITEM),
        ("POST /Items/m1/PlaybackInfo", 200, r#"{"MediaSources":[{"Id":"src","TranscodingUrl":"/videos/m1/master.m3u8?TranscodeReasons=VideoCodecNotSupported"}]}"#),
    ]);
    let c = signed_in(&base);
    let ask = |conversion| matches!(prepare(&c, &Decoders::default(), "m1", PlayOptions { conversion, ..Default::default() }).unwrap(), Prepared::AskForVideoConversion);
    assert!(ask(Conversion::AsNeeded) && ask(Conversion::Audio) && !ask(Conversion::Video));
}

#[test]
fn untrusted_certificate_stops_before_plain_http() {
    // A TLS server whose certificate nobody trusts: http must not be tried.
    let cert = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    #[allow(deprecated)]
    let cfg = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert.cert.der().clone()], rustls::pki_types::PrivateKeyDer::Pkcs8(cert.signing_key.serialize_der().into()))
        .unwrap();
    let cfg = Arc::new(cfg);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let connections = Arc::new(Mutex::new(0));
    let count = connections.clone();
    std::thread::spawn(move || {
        for mut s in listener.incoming().flatten() {
            *count.lock().unwrap() += 1;
            let mut tls = rustls::ServerConnection::new(cfg.clone()).unwrap();
            while tls.is_handshaking() && tls.complete_io(&mut s).is_ok() {}
        }
    });
    let e = client().discover(&address).unwrap_err();
    assert!(matches!(e, Error::Certificate(_)), "{e:?}");
    assert_eq!(*connections.lock().unwrap(), 1);
}

#[test]
fn unplayable_item_is_an_error() {
    let (base, _) = serve(&[("GET /Items/m1", 200, ITEM), ("POST /Items/m1/PlaybackInfo", 200, r#"{"MediaSources":[],"ErrorCode":"NoCompatibleStream"}"#)]);
    assert!(matches!(prepare(&signed_in(&base), &Decoders::default(), "m1", PlayOptions::default()), Err(Error::Http { status: 415, .. })));
}

#[test]
fn images_are_cached_on_disk() {
    let (base, log) = serve(&[("GET /Items/i/Images/Primary", 200, "JPEGDATA")]);
    let dir = std::env::temp_dir().join(format!("jg-flow-{}", std::process::id()));
    let cache = images::DiskCache::new(dir.clone(), 1 << 20);
    let img = ImageRef { item_id: "i".into(), kind: "Primary", tag: "t".into() };
    for _ in 0..2 {
        assert_eq!(images::fetch(&signed_in(&base), &cache, &img, 360).unwrap(), b"JPEGDATA");
    }
    assert_eq!(log.lock().unwrap().len(), 1);
    let _ = std::fs::remove_dir_all(dir);
}

/// Against a full server: `JELLYGLASS_TEST_URL=127.0.0.1:8096 cargo test -- --ignored`
/// (user demo / password demo).
#[test]
#[ignore]
fn live_server() {
    let url = std::env::var("JELLYGLASS_TEST_URL").expect("JELLYGLASS_TEST_URL");
    let c = client();
    let (base, info) = c.discover(&url).unwrap();
    let c = c.with_session(c.login(&base, &info.server_name, "demo", "demo").unwrap());
    let libs = c.libraries().unwrap();
    assert!(!c.resume(10).unwrap().is_empty());
    c.next_up(None, 10).unwrap();
    for l in &libs {
        assert!(!c.latest(&l.id, 10).unwrap().is_empty());
    }
    let all = c.items(&ItemsQuery { parent_id: Some(libs[0].id.clone()), types: "Movie", sort_by: "SortName", limit: 5, ..Default::default() }).unwrap();
    assert!(all.total_record_count > 5 && all.items.len() == 5);
    let series = c.items(&ItemsQuery { types: "Series", limit: 1, ..Default::default() }).unwrap().items.remove(0);
    let season = c.seasons(&series.id).unwrap().remove(0);
    let ep = c.episodes(&series.id, &season.id).unwrap().remove(0);
    let (pb, req) = ready(&c, &ep.id, PlayOptions::default());
    assert!(req.url.contains("static=true"));
    report(&c, &pb, Report::Stop, PlayerState { position_ms: 60_000, ..Default::default() }).unwrap();
    assert_eq!(c.item(&ep.id).unwrap().user_data.playback_position_ticks, 600_000_000);
    assert!(!c.search("glass", 10).unwrap().is_empty());
    c.logout().unwrap();
}
