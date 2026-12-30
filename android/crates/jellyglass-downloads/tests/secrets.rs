//! In its own process, because it installs a global logger.

mod common;

use std::{fs, path::Path, sync::Mutex};

use common::*;
use jellyglass_downloads::{AuthStyle, ErrorKind, ServerConfig, SubtitleSpec};

struct Capture(Mutex<String>);

impl log::Log for Capture {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }
    fn log(&self, record: &log::Record) {
        let line = format!("{} {}\n", record.target(), record.args());
        self.0.lock().unwrap().push_str(&line);
    }
    fn flush(&self) {}
}

static LOG: Capture = Capture(Mutex::new(String::new()));

fn read_all(dir: &Path, out: &mut Vec<u8>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            read_all(&path, out);
        } else {
            out.extend(fs::read(path).unwrap());
        }
    }
}

#[test]
fn the_token_is_never_logged_stored_or_reported() {
    log::set_logger(&LOG).unwrap();
    log::set_max_level(log::LevelFilter::Trace);
    let dir = tempfile::tempdir().unwrap();
    let server = TestServer::start(1 << 20);
    let mut reported = String::new();

    for auth in [AuthStyle::Header, AuthStyle::Query] {
        let config = server.config().with_auth(auth);
        reported += &format!("{config:?}");
        let engine = connect(dir.path(), &server);
        let events = engine.subscribe();
        engine.set_server(config);
        let id = format!("{auth:?}");
        let mut spec = spec(&id);
        spec.media_path += &format!("&ApiKey={TOKEN_ENCODED}");
        spec.subtitles.push(SubtitleSpec { key: "1".into(), path: format!("/x/Subtitles/1.srt?ApiKey={TOKEN_ENCODED}"), file_name: "s.srt".into() });
        server.set(|b| (b.drop_after, b.fail_next) = (Some(300_000), 2));
        engine.enqueue(spec.clone()).unwrap();
        reported += &format!("{:?}", assert_complete(&engine, &id, &server));

        // Failures at every level: refused, unreachable, malformed address.
        for (n, bad) in [server.url.as_str(), "http://127.0.0.1:1", "http://[bad"].into_iter().enumerate() {
            server.set(|b| b.status = Some(403));
            engine.set_server(ServerConfig::new("srv", bad, TOKEN).with_auth(auth));
            let id = format!("{id}{n}");
            engine.enqueue(jellyglass_downloads::DownloadSpec { id: id.clone(), ..spec.clone() }).unwrap();
            let expected = [ErrorKind::Auth, ErrorKind::Network, ErrorKind::BadResponse][n];
            assert_eq!(wait_error(&engine, &id), expected);
        }
        server.set(|b| b.status = None);
        reported += &format!("{:?}", engine.snapshots());
        drop(engine);
        reported += &format!("{:?}", events.try_iter().collect::<Vec<_>>());
        server.log().requests.clear();
    }

    let mut stored = Vec::new();
    read_all(dir.path(), &mut stored);
    let logged = LOG.0.lock().unwrap().clone();
    assert!(logged.contains("completed") && logged.contains("failed"), "the logger must have captured something");
    for (what, text) in [("log", logged), ("disk", String::from_utf8_lossy(&stored).into_owned()), ("api", reported)] {
        assert!(!text.contains(TOKEN) && !text.contains(TOKEN_ENCODED), "token found in {what}");
    }
}
