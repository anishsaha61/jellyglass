//! Against `ci/fake_qbit.py` in the ways of 4.6, 5.1 and 5.3. Needs `python3`.
//! With `QBIT_URL`, `QBIT_USER` and `QBIT_PASSWORD` set, `real_server` also runs against a real one:
//! it adds a torrent and deletes it again.

use jellyglass_qbit::*;
use serde_json::Value;
use std::{
    io::{BufRead, BufReader},
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::Duration,
};

const PASSWORD: &str = "p&ss+w0rd %41";
const VERSIONS: [&str; 3] = ["4.6", "5.1", "5.3"];

struct Fake {
    child: Child,
    dir: PathBuf,
    port: String,
}

impl Fake {
    fn start(name: &str, version: &str, options: &[&str]) -> Self {
        let dir =
            std::env::temp_dir().join(format!("jg-qbit-{}-{name}-{version}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../../ci/fake_qbit.py");
        let mut child = Command::new("python3")
            .arg(script)
            .arg(&dir)
            .args(["0", version])
            .args(options)
            .stdout(Stdio::piped())
            .spawn()
            .expect("python3");
        let mut port = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut port)
            .unwrap();
        Self {
            child,
            dir,
            port: port.trim().to_owned(),
        }
    }

    fn client(&self, path: &str, user: &str, password: &str) -> Client {
        let url = format!("127.0.0.1:{}{path}", self.port);
        Client::new(
            Config::new(&url, user, password).unwrap(),
            Session::default(),
        )
    }

    fn good(&self) -> Client {
        self.client("", "admin", PASSWORD)
    }

    fn log(&self) -> Vec<Value> {
        let text = std::fs::read_to_string(self.dir.join("qbit.jsonl")).unwrap();
        text.lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn logins(&self) -> usize {
        self.log()
            .iter()
            .filter(|r| r["path"].as_str().unwrap().ends_with("auth/login"))
            .count()
    }

    fn flag(&self, name: &str) {
        std::fs::write(self.dir.join(name), "").unwrap();
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn kind<T: std::fmt::Debug>(r: Result<T, Error>) -> ErrorKind {
    r.unwrap_err().kind
}

fn main(c: &Client) -> Main {
    let mut m = Main::default();
    m.apply(c.sync(0).unwrap());
    m
}

fn named<'a>(m: &'a Main, name: &str) -> &'a Torrent {
    m.torrents
        .values()
        .find(|t| t.name.starts_with(name))
        .unwrap_or_else(|| panic!("no {name}"))
}

#[test]
fn signs_in_and_follows_changes() {
    for version in VERSIONS {
        let f = Fake::start("sync", version, &[]);
        let c = f.good();
        let server = c.test().unwrap();
        assert!(server.version.starts_with(&format!("v{version}")) && !server.open);
        let mut m = main(&c);
        assert!(m.torrents.len() > 5 && m.categories.contains("radarr"));
        assert!(m.totals.down_speed > 0 && m.totals.free_space.is_some());
        let (paused, rid) = (named(&m, "Glass"), m.rid);
        assert_eq!(paused.state, TorrentState::Paused, "{version}");
        c.act(&Action::Resume(paused.hash.clone())).unwrap();
        let d = c.sync(rid).unwrap();
        assert!(
            !format!("{d:?}").contains("debian"),
            "{version}: only what changed"
        );
        m.apply(d);
        assert_eq!(named(&m, "Glass").state, TorrentState::Downloading);
        assert_eq!(
            named(&m, "Glass").category,
            "radarr",
            "kept from the first answer"
        );
        // An answer that was lost: ask again from the same point.
        m.apply(c.sync(m.rid).unwrap());
        c.sync(m.rid).unwrap();
        m.apply(c.sync(m.rid).unwrap());
        assert_eq!(m, {
            let mut full = main(&c);
            full.rid = m.rid;
            for (h, t) in &mut full.torrents {
                (t.down_speed, t.progress) = (m.torrents[h].down_speed, m.torrents[h].progress);
            }
            full.totals.down_speed = m.totals.down_speed;
            full
        });
        assert_eq!(f.logins(), 1);
        // The next start of the app needs no login.
        let again = Client::new(c.config().clone(), c.session());
        main(&again);
        assert_eq!(f.logins(), 1);
    }
}

#[test]
fn every_action_arrives() {
    use Action as A;
    for version in VERSIONS {
        let f = Fake::start("act", version, &[]);
        let c = f.good();
        let m = main(&c);
        let hash = |n: &str| named(&m, n).hash.clone();
        let (neon, station) = (hash("Neon"), hash("Orbital"));
        for a in [
            A::Pause(neon.clone()),
            A::ForceStart {
                hash: station.clone(),
                on: true,
            },
            A::Recheck(hash("Night")),
            A::Reannounce(neon.clone()),
            A::Move {
                hash: station.clone(),
                to: QueueMove::Top,
            },
            A::Limit {
                hash: station.clone(),
                direction: Direction::Down,
                limit: Some(3 << 20),
            },
            A::Limit {
                hash: station.clone(),
                direction: Direction::Up,
                limit: None,
            },
            A::GlobalLimit {
                direction: Direction::Up,
                limit: Some(1 << 20),
            },
            A::Delete {
                hash: hash("Lost"),
                files: false,
            },
            A::Delete {
                hash: hash("Copper"),
                files: true,
            },
        ] {
            c.act(&a).unwrap_or_else(|e| panic!("{version} {a:?}: {e}"));
        }
        let m = main(&c);
        assert_eq!(named(&m, "Neon").state, TorrentState::Paused);
        let s = &m.torrents[&station];
        assert_eq!(
            (s.force_start, s.queue_position, s.down_limit, s.up_limit),
            (true, Some(1), Some(3 << 20), None)
        );
        assert_eq!(named(&m, "Night").state, TorrentState::Checking);
        assert_eq!(m.totals.up_limit, Some(1 << 20));
        assert!(m
            .torrents
            .values()
            .all(|t| !t.name.starts_with("Lost") && !t.name.starts_with("Copper")));
        let deletes: Vec<_> = f
            .log()
            .iter()
            .filter(|r| r["path"] == "/api/v2/torrents/delete")
            .map(|r| r["body"]["deleteFiles"].clone())
            .collect();
        assert_eq!(deletes, ["false", "true"]);

        // Setting is not toggling: twice is the same as once.
        for on in [true, true] {
            c.act(&A::AlternativeLimits(on)).unwrap();
        }
        assert!(main(&c).totals.alternative_limits);
        c.act(&A::AlternativeLimits(false)).unwrap();
        assert!(!main(&c).totals.alternative_limits);
    }
}

#[test]
fn adds_links() {
    for version in VERSIONS {
        let f = Fake::start("add", version, &[]);
        let c = f.good();
        let add = |link: &str, paused| {
            c.act(&Action::Add {
                link: link.into(),
                category: "radarr".into(),
                paused,
            })
        };
        let magnet = "magnet:?xt=urn:btih:00112233445566778899aabbccddeeff00112233&dn=New+Film+%26+more&tr=https%3A%2F%2Ft.example%2Fa";
        add(magnet, true).unwrap();
        add("https://files.example/x.torrent?a=1&b=2", false).unwrap();
        let m = main(&c);
        let new = named(&m, "New Film & more");
        assert_eq!(
            (new.state, new.category.as_str()),
            (TorrentState::Paused, "radarr"),
            "{version}"
        );
        assert_eq!(named(&m, "x.torrent").state, TorrentState::Metadata);
        assert_eq!(
            kind(add(magnet, false)),
            ErrorKind::Refused,
            "a second time"
        );
        let sent = f.log().len();
        assert_eq!(kind(add("not a link", false)), ErrorKind::Refused);
        assert_eq!(f.log().len(), sent, "not even sent");
    }
}

#[test]
fn shows_files_and_trackers() {
    for version in VERSIONS {
        let f = Fake::start("details", version, &[]);
        let c = f.good();
        let m = main(&c);
        let d = c.details(&named(&m, "Neon").hash).unwrap();
        assert_eq!(d.files[1].name, "Subs/English.srt");
        assert!(d.files[2].skipped && !d.files[0].skipped);
        assert!(d
            .trackers
            .iter()
            .any(|t| t.name == "tracker.example" && t.status == TrackerStatus::Working));
        assert!(d
            .trackers
            .iter()
            .any(|t| t.status == TrackerStatus::Failing && t.message == "unregistered torrent"));
        assert!(c
            .details(&named(&m, "magnet").hash)
            .unwrap()
            .files
            .is_empty());
        assert_eq!(kind(c.details("ff")), ErrorKind::NotFound);
    }
}

#[test]
fn a_wrong_password_is_tried_once() {
    for version in VERSIONS {
        let f = Fake::start("wrong", version, &[]);
        let c = f.client("", "admin", "nope");
        assert_eq!(kind(c.test()), ErrorKind::WrongPassword, "{version}");
        for _ in 0..5 {
            assert_eq!(kind(c.sync(0)), ErrorKind::WrongPassword);
        }
        // Not even by the next start of the app.
        let next = Client::new(c.config().clone(), c.session());
        assert_eq!(kind(next.sync(0)), ErrorKind::WrongPassword);
        assert_eq!(f.logins(), 1);
        // Without anything to log in with, no attempt is wasted.
        assert_eq!(kind(f.client("", "", "").test()), ErrorKind::Config);
        assert_eq!(f.logins(), 1);
        for _ in 0..4 {
            assert_eq!(
                kind(f.client("", "admin", "nope").test()),
                ErrorKind::WrongPassword
            );
        }
        assert_eq!(kind(f.good().test()), ErrorKind::Banned, "{version}");
    }
}

#[test]
fn an_expired_session_is_renewed_once() {
    for version in VERSIONS {
        let f = Fake::start("expired", version, &[]);
        let c = f.good();
        let mut m = main(&c);
        f.flag("qbit-expire");
        m.apply(c.sync(m.rid).unwrap());
        assert!(m.torrents.len() > 5);
        assert_eq!(f.logins(), 2);
        // Also for an action, which must then happen exactly once.
        f.flag("qbit-expire");
        let hash = named(&m, "Orbital").hash.clone();
        c.act(&Action::Move {
            hash: hash.clone(),
            to: QueueMove::Down,
        })
        .unwrap();
        assert_eq!(main(&c).torrents[&hash].queue_position, Some(3));
        assert_eq!(f.logins(), 3);
        // Requests that fail together sign in together.
        f.flag("qbit-expire");
        std::thread::scope(|s| {
            for _ in 0..6 {
                s.spawn(|| c.sync(0).unwrap());
            }
        });
        assert_eq!(f.logins(), 4);
    }
}

#[test]
fn needs_no_password_where_qbittorrent_asks_for_none() {
    for version in VERSIONS {
        let f = Fake::start("bypass", version, &["bypass"]);
        let c = f.client("", "", "");
        assert!(c.test().unwrap().open);
        let mut m = main(&c);
        let first = m.rid;
        m.apply(c.sync(m.rid).unwrap());
        assert_eq!(m.rid, first + 1, "one session, not one per request");
        assert_eq!(f.logins(), 0);
    }
}

#[test]
fn knows_what_is_wrong_with_an_address() {
    for version in VERSIONS {
        let f = Fake::start("address", version, &["/qbit"]);
        assert!(f.client("/qbit/", "admin", PASSWORD).test().is_ok());
        assert_eq!(kind(f.good().test()), ErrorKind::NotQbittorrent);
        // A name it does not know. No password is sent there.
        let before = f.logins();
        let url = format!("http://localhost:{}/qbit", f.port);
        let c = Client::new(
            Config::new(&url, "admin", PASSWORD).unwrap(),
            Session::default(),
        );
        assert_eq!(kind(c.test()), ErrorKind::HostRefused);
        assert_eq!(f.logins(), before);
        f.flag("qbit-down");
        assert_eq!(
            kind(f.client("/qbit", "admin", PASSWORD).test()),
            ErrorKind::Unavailable
        );
    }
    let nobody = Client::new(
        Config::new("127.0.0.1:1", "a", "b").unwrap(),
        Session::default(),
    );
    assert_eq!(kind(nobody.test()), ErrorKind::Network);
}

#[test]
fn signs_out() {
    for version in VERSIONS {
        let f = Fake::start("logout", version, &[]);
        let c = f.good();
        main(&c);
        let old = Client::new(Config::new(c.config().url(), "", "").unwrap(), c.session());
        c.logout().unwrap();
        assert_eq!(c.session().secrets().count(), 0);
        assert_eq!(
            kind(old.sync(0)),
            ErrorKind::Config,
            "the cookie no longer works"
        );
    }
}

#[test]
fn real_server() {
    let var = |n| std::env::var(n).ok();
    let Some(url) = var("QBIT_URL") else { return };
    let (user, password) = (
        var("QBIT_USER").unwrap_or_default(),
        var("QBIT_PASSWORD").unwrap_or_default(),
    );
    let bad = Client::new(
        Config::new(&url, &user, "certainly wrong").unwrap(),
        Session::default(),
    );
    assert_eq!(kind(bad.test()), ErrorKind::WrongPassword);
    let c = Client::new(
        Config::new(&url, &user, &password).unwrap(),
        Session::default(),
    );
    println!("{:?}", c.test().unwrap());
    let mut m = main(&c);
    let wait = |m: &mut Main, what: &str, f: &dyn Fn(&Main) -> bool| {
        for _ in 0..40 {
            m.apply(c.sync(m.rid).unwrap());
            if f(m) {
                return println!("ok: {what}");
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        panic!("{what}: {m:#?}");
    };
    let h = "00112233445566778899aabbccddeeff00112233".to_owned();
    let magnet = format!("magnet:?xt=urn:btih:{h}&dn=Jellyglass+%26+test&tr=https%3A%2F%2Ft.invalid%2FKEY%2Fannounce");
    let add = |link: &str| {
        c.act(&Action::Add {
            link: link.into(),
            category: String::new(),
            paused: true,
        })
    };
    add(&magnet).unwrap();
    wait(&mut m, "added and stopped", &|m| {
        m.torrents
            .get(&h)
            .is_some_and(|t| t.name == "Jellyglass & test" && t.state == TorrentState::Paused)
    });
    assert_eq!(kind(add(&magnet)), ErrorKind::Refused);
    c.act(&Action::Resume(h.clone())).unwrap();
    wait(&mut m, "started", &|m| !m.torrents[&h].state.is_stopped());
    c.act(&Action::ForceStart {
        hash: h.clone(),
        on: true,
    })
    .unwrap();
    wait(&mut m, "forced", &|m| m.torrents[&h].force_start);
    c.act(&Action::Limit {
        hash: h.clone(),
        direction: Direction::Down,
        limit: Some(1 << 20),
    })
    .unwrap();
    wait(&mut m, "limited", &|m| {
        m.torrents[&h].down_limit == Some(1 << 20)
    });
    let limit = |limit| {
        c.act(&Action::GlobalLimit {
            direction: Direction::Down,
            limit,
        })
        .unwrap()
    };
    limit(Some(5 << 20));
    wait(&mut m, "all limited", &|m| {
        m.totals.down_limit == Some(5 << 20)
    });
    limit(None);
    wait(&mut m, "not limited", &|m| m.totals.down_limit.is_none());
    for on in [true, false] {
        c.act(&Action::AlternativeLimits(on)).unwrap();
        wait(&mut m, "alternative limits", &|m| {
            m.totals.alternative_limits == on
        });
    }
    c.act(&Action::Recheck(h.clone())).unwrap();
    c.act(&Action::Reannounce(h.clone())).unwrap();
    let moved = c.act(&Action::Move {
        hash: h.clone(),
        to: QueueMove::Top,
    });
    println!("queueing {}: {moved:?}", m.totals.queueing);
    assert_eq!(moved.is_ok(), m.totals.queueing);
    println!("{:?}", c.details(&h).unwrap());
    c.act(&Action::Pause(h.clone())).unwrap();
    wait(&mut m, "stopped", &|m| m.torrents[&h].state.is_stopped());
    c.act(&Action::Delete {
        hash: h.clone(),
        files: true,
    })
    .unwrap();
    wait(&mut m, "deleted", &|m| !m.torrents.contains_key(&h));
    c.logout().unwrap();
}
