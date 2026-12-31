//! The client against a small server that answers like GitHub: list, redirect, file in parts.

use jellyglass_updates::{Client, ErrorKind, Package, Release, Source, APP_ID, REPOSITORY};
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Default)]
struct State {
    url: String,
    apk: Vec<u8>,
    checksum: String,
    digest: Option<String>,
    /// Status and headers instead of the list.
    refuse: Option<(u16, String)>,
    /// Hang up in the middle of this many answers with a part of the file.
    cut: u32,
    /// Send the whole file whatever was asked.
    no_ranges: bool,
    redirect: Option<String>,
    log: Vec<String>,
}

type Shared = Arc<Mutex<State>>;

fn serve(shared: &Shared, mut w: TcpStream) -> Option<()> {
    let mut r = BufReader::new(w.try_clone().ok()?);
    let (mut line, mut range, mut agent) = (String::new(), None, String::new());
    r.read_line(&mut line).ok()?;
    loop {
        let mut h = String::new();
        if r.read_line(&mut h).ok()? == 0 || h.trim().is_empty() {
            break;
        }
        let (k, v) = h.split_once(':')?;
        match k.to_ascii_lowercase().as_str() {
            "range" => range = v.trim().strip_prefix("bytes=")?.split_once('-').map(|(a, b)| (a.parse::<usize>().unwrap(), b.parse::<usize>().unwrap())),
            "user-agent" => agent = v.trim().to_owned(),
            "authorization" => panic!("no token belongs here"),
            _ => {}
        }
    }
    assert!(!agent.is_empty(), "GitHub refuses requests without a user agent");
    let path = line.split(' ').nth(1)?.to_owned();
    let mut s = shared.lock().unwrap();
    s.log.push(match range {
        Some((a, b)) => format!("{path} {a}-{b}"),
        None => path.clone(),
    });
    let send = |w: &mut TcpStream, head: &str, body: &[u8]| {
        write!(w, "HTTP/1.1 {head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).ok()?;
        w.write_all(body).ok()
    };
    if path.starts_with(&format!("/repos/{REPOSITORY}/releases?")) {
        if let Some((status, headers)) = &s.refuse {
            return send(&mut w, &format!("{status} X{headers}"), b"{}");
        }
        let release = |tag: &str, pre: bool| {
            json!({ "tag_name": tag, "draft": false, "prerelease": pre, "body": "### Added\n- New\n\n---\nBuilt from abc (build 12).", "assets": [
                { "name": "jellyglass.apk", "size": s.apk.len(), "state": "uploaded", "digest": s.digest, "browser_download_url": format!("{}/dl/{tag}/jellyglass.apk", s.url) },
                { "name": "jellyglass.apk.sha256", "size": 80, "state": "uploaded", "browser_download_url": format!("{}/dl/{tag}/jellyglass.apk.sha256", s.url) },
            ]})
        };
        // The first page is full of releases of something else.
        let list = if path.ends_with("&page=1") { (0..100).map(|i| release(&format!("v9.0.{i}"), false)).collect() } else { vec![release("android-latest", true), release("android-v1.1.0", false), release("android-v1.0.9", false)] };
        return send(&mut w, "200 X", json!(list).to_string().as_bytes());
    }
    match path.as_str() {
        "/dl/android-v1.1.0/jellyglass.apk.sha256" => {
            let text = s.checksum.clone();
            send(&mut w, "200 X", text.as_bytes())
        }
        "/dl/android-v1.1.0/jellyglass.apk" => {
            let to = s.redirect.clone().unwrap_or_else(|| "/store/file?sig=1".into());
            send(&mut w, &format!("302 X\r\nLocation: {to}"), b"")
        }
        "/store/file?sig=1" => {
            let (a, b) = range?;
            if s.no_ranges {
                return send(&mut w, "200 X", &s.apk);
            }
            let body = s.apk[a..=b.min(s.apk.len() - 1)].to_vec();
            let head = format!("206 X\r\nContent-Range: bytes {a}-{b}/{}", s.apk.len());
            if s.cut > 0 {
                s.cut -= 1;
                write!(w, "HTTP/1.1 {head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).ok()?;
                return w.write_all(&body[..body.len() / 2]).ok();
            }
            send(&mut w, &head, &body)
        }
        _ => send(&mut w, "404 X", b""),
    }
}

fn sha(data: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, data).as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

struct Test {
    server: Shared,
    client: Client,
    dir: tempfile::TempDir,
    apk: Vec<u8>,
}

fn setup() -> Test {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let apk: Vec<u8> = (0..5_000_000u32).map(|i| (i % 253) as u8).collect();
    let server = Arc::new(Mutex::new(State { url: url.clone(), checksum: format!("{}  jellyglass.apk\n", sha(&apk)), apk: apk.clone(), ..Default::default() }));
    let s = server.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let s = s.clone();
            std::thread::spawn(move || serve(&s, stream));
        }
    });
    Test { server, client: Client::new(Source::test(&url).unwrap()), dir: tempfile::tempdir().unwrap(), apk }
}

fn installed(version: &str, code: i64) -> Package {
    Package { package: APP_ID.into(), version_name: version.into(), version_code: code, signers: vec!["aa".into()] }
}

impl Test {
    fn release(&self) -> Release {
        self.client.latest(&installed("1.0.0", 10)).unwrap().expect("a release")
    }

    fn download(&self, r: &Release) -> Result<Vec<u8>, ErrorKind> {
        let (path, sum) = self.client.download(r, self.dir.path(), &AtomicBool::new(false), &mut |_| ()).map_err(|e| e.kind)?;
        let data = std::fs::read(path).unwrap();
        assert_eq!(sum, sha(&data));
        Ok(data)
    }

    fn parts(&self) -> Vec<String> {
        self.server.lock().unwrap().log.iter().filter_map(|l| l.strip_prefix("/store/file?sig=1 ").map(str::to_owned)).collect()
    }

    fn files(&self) -> usize {
        std::fs::read_dir(self.dir.path()).unwrap().count()
    }
}

#[test]
fn finds_the_newest_android_release_behind_a_page_of_others() {
    let t = setup();
    let r = t.release();
    assert_eq!((r.version.as_str(), r.build, r.notes.as_str()), ("1.1.0", Some(12), "### Added\n- New"));
    assert_eq!(t.client.latest(&installed("1.1.0", 12)).unwrap(), None);
    assert_eq!(t.client.latest(&installed("0.0.0-dev.12", 12)).unwrap(), None);
}

#[test]
fn downloads_in_parts_and_keeps_the_file() {
    let t = setup();
    std::fs::write(t.dir.path().join("jellyglass-1.0.0.apk"), "old").unwrap();
    let r = t.release();
    let mut seen = Vec::new();
    t.client.download(&r, t.dir.path(), &AtomicBool::new(false), &mut |n| seen.push(n)).unwrap();
    assert!(seen.is_sorted() && seen.last() == Some(&5_000_000));
    assert_eq!(t.parts(), ["0-2097151", "2097152-4194303", "4194304-4999999"]);
    assert_eq!(t.files(), 1, "the old file is gone, no part is left");
    assert_eq!(t.download(&r).unwrap(), t.apk);
    assert_eq!(t.parts().len(), 3, "not fetched again");
}

#[test]
fn goes_on_after_a_lost_connection() {
    let t = setup();
    t.server.lock().unwrap().cut = 3;
    assert_eq!(t.download(&t.release()).unwrap(), t.apk);
    let parts = t.parts();
    assert!(parts[1].starts_with("1048576-"), "{parts:?}");
}

#[test]
fn gives_up_when_offline_and_resumes_later() {
    let t = setup();
    let r = t.release();
    let cancel = AtomicBool::new(false);
    let e = t.client.download(&r, t.dir.path(), &cancel, &mut |n| cancel.store(n > 3_000_000, Ordering::Relaxed)).unwrap_err();
    assert_eq!(e.kind, ErrorKind::Cancelled);
    assert_eq!(t.files(), 1);
    t.server.lock().unwrap().log.clear();
    assert_eq!(t.download(&r).unwrap(), t.apk);
    assert!(t.parts()[0].starts_with("3"), "{:?}", t.parts());

    let gone = Client::new(Source::test("http://127.0.0.1:1").unwrap());
    assert_eq!(gone.latest(&installed("1.0.0", 1)).unwrap_err().kind, ErrorKind::Offline);
}

#[test]
fn a_server_without_parts() {
    let t = setup();
    t.server.lock().unwrap().no_ranges = true;
    assert_eq!(t.download(&t.release()).unwrap(), t.apk);
}

#[test]
fn refuses_a_file_that_is_not_the_published_one() {
    let t = setup();
    let r = t.release();
    t.server.lock().unwrap().apk[3_000_000] ^= 1;
    assert_eq!(t.download(&r), Err(ErrorKind::Checksum));
    assert_eq!(t.files(), 0, "nothing of it is kept");
    // Its beginning was fetched while the file was another one.
    std::fs::write(t.dir.path().join("jellyglass-1.1.0.apk.part"), "wrong").unwrap();
    t.server.lock().unwrap().apk = t.apk.clone();
    assert_eq!(t.download(&r).unwrap(), t.apk);

    t.server.lock().unwrap().digest = Some(format!("sha256:{}", "0".repeat(64)));
    assert_eq!(t.download(&t.release()), Err(ErrorKind::Checksum));
    t.server.lock().unwrap().checksum = "<html>".into();
    assert_eq!(t.download(&r), Err(ErrorKind::BadRelease));
}

#[test]
fn refuses_another_size_and_another_host() {
    let t = setup();
    let r = t.release();
    t.server.lock().unwrap().apk.push(0);
    assert_eq!(t.download(&r), Err(ErrorKind::BadRelease));
    t.server.lock().unwrap().apk.pop();
    t.server.lock().unwrap().redirect = Some("http://localhost:1/file".into());
    assert_eq!(t.download(&r), Err(ErrorKind::BadRelease));
}

#[test]
fn understands_githubs_limit() {
    let t = setup();
    let refuse = |status, headers: &str| {
        t.server.lock().unwrap().refuse = Some((status, headers.into()));
        t.client.latest(&installed("1.0.0", 1)).unwrap_err()
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64;
    let e = refuse(403, "\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 4000000000");
    assert_eq!((e.kind, e.retry_at), (ErrorKind::RateLimited, Some(4_000_000_000_000)));
    let e = refuse(429, "\r\nRetry-After: 60");
    assert_eq!(e.kind, ErrorKind::RateLimited);
    assert!((now + 60_000..now + 70_000).contains(&e.retry_at.unwrap()));
    assert_eq!(refuse(403, "\r\nX-RateLimit-Remaining: 7").kind, ErrorKind::Server);
    assert_eq!(refuse(500, "").kind, ErrorKind::Server);
}
