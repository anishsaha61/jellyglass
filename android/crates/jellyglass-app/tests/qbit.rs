//! Torrents in the pure state machine: when qBittorrent is asked, when not, and what an answer does.

use jellyglass_app::{
    qbit::{Action, Delta, Server},
    *,
};
use serde_json::{json, Value};

fn info() -> QbitInfo {
    QbitInfo {
        url: "http://h:8080".into(),
        username: "admin".into(),
        encrypted: false,
    }
}

fn send(s: &mut State, msg: Msg) -> Vec<Effect> {
    update(s, msg)
}

/// Signed in, with qBittorrent, on the home page.
fn ready() -> State {
    let mut s = State::default();
    send(&mut s, Msg::Shown);
    let account = Account {
        server_id: "srv".into(),
        server_url: "https://h".into(),
        server_name: "Home".into(),
        user_id: "u".into(),
        user_name: "n".into(),
    };
    let data = LocalData {
        account: Some(account),
        qbit: Some(info()),
        ..Default::default()
    };
    let fx = send(&mut s, Msg::Local(Box::new(data)));
    assert_eq!(asked(&fx), None, "nothing is asked from the home page");
    s
}

fn asked(fx: &[Effect]) -> Option<(u64, i64)> {
    let mut found = fx.iter().filter_map(|e| match e {
        Effect::SyncTorrents { generation, rid } => Some((*generation, *rid)),
        _ => None,
    });
    let first = found.next();
    assert!(found.next().is_none(), "asked twice: {fx:?}");
    first
}

fn timer(fx: &[Effect]) -> Option<(u64, u64)> {
    fx.iter().find_map(|e| match e {
        Effect::StartTimer {
            timer: Timer::TorrentPoll,
            generation,
            after_ms,
        } => Some((*generation, *after_ms)),
        _ => None,
    })
}

fn answer(s: &mut State, generation: u64, v: Value) -> Vec<Effect> {
    let result = Ok(Box::new(Delta::parse(v).unwrap()));
    send(
        s,
        Msg::TorrentsSynced {
            generation,
            result,
            at: 1,
        },
    )
}

fn fail(s: &mut State, generation: u64, kind: ErrorKind) -> Vec<Effect> {
    let result = Err(AppError::new(kind, "message", "detail"));
    send(
        s,
        Msg::TorrentsSynced {
            generation,
            result,
            at: 1,
        },
    )
}

fn tick(s: &mut State, generation: u64) -> Vec<Effect> {
    let timer = Timer::TorrentPoll;
    send(s, Msg::Timer { timer, generation })
}

fn full() -> Value {
    json!({ "rid": 1, "full_update": true, "torrents": { "a": { "name": "A", "state": "downloading" }, "b": { "name": "B" } } })
}

/// On the list of torrents, with the first answer applied. Returns the waiting timer.
fn listing() -> (State, u64) {
    let mut s = ready();
    let (generation, rid) = asked(&send(&mut s, Msg::SelectTab(Tab::Requests))).unwrap();
    assert_eq!((s.requests.section, rid), (Section::Torrents, 0));
    let (next, after) = timer(&answer(&mut s, generation, full())).unwrap();
    assert_eq!(after, 2000);
    (s, next)
}

fn pause() -> Action {
    Action::Pause("a".into())
}

#[test]
fn asks_for_changes_only_while_on_screen() {
    let (mut s, waiting) = listing();
    let (generation, rid) = asked(&tick(&mut s, waiting)).unwrap();
    assert_eq!(rid, 1, "only what changed");
    assert_eq!(asked(&send(&mut s, Msg::Refresh)), None, "one at a time");
    let fx = answer(&mut s, generation, json!({ "rid": 2 }));
    let (waiting, _) = timer(&fx).unwrap();

    let leave: [(Msg, Msg); 4] = [
        (Msg::Hidden, Msg::Shown),
        (Msg::SelectTab(Tab::Home), Msg::SelectTab(Tab::Requests)),
        (
            Msg::OpenSection(Section::Search),
            Msg::OpenSection(Section::Torrents),
        ),
        (Msg::Open(Route::Item { id: "m".into() }), Msg::Back),
    ];
    let mut waiting = waiting;
    for (out, back) in leave {
        let what = format!("{out:?}");
        assert_eq!(asked(&send(&mut s, out)), None);
        assert!(tick(&mut s, waiting).is_empty(), "{what}: stopped");
        let (generation, rid) = asked(&send(&mut s, back)).unwrap_or_else(|| panic!("{what}"));
        assert_eq!(rid, 2, "{what}: goes on from what is known");
        // An answer that comes after leaving again is kept but plans nothing.
        send(&mut s, Msg::Hidden);
        assert_eq!(
            timer(&answer(&mut s, generation, json!({ "rid": 2 }))),
            None
        );
        let (generation, _) = asked(&send(&mut s, Msg::Shown)).unwrap();
        waiting = timer(&answer(&mut s, generation, json!({ "rid": 2 })))
            .unwrap()
            .0;
    }
}

#[test]
fn goes_on_by_itself_only_when_that_can_help() {
    let (mut s, waiting) = listing();
    let (generation, _) = asked(&tick(&mut s, waiting)).unwrap();
    let (waiting, after) = timer(&fail(&mut s, generation, ErrorKind::Offline)).unwrap();
    assert_eq!(after, 5000);
    assert_eq!(s.qbit.main.torrents.len(), 2, "the old list stays");
    assert!(send(&mut s, Msg::Torrent(pause())).is_empty(), "not queued");
    assert_eq!(s.notices.len(), 1);
    assert_eq!(
        s.connection,
        Connection::Unknown,
        "Jellyfin is another matter"
    );

    let (generation, _) = asked(&tick(&mut s, waiting)).unwrap();
    for kind in [ErrorKind::ServerRefused, ErrorKind::SignedOut] {
        let mut s = ready();
        let (g, _) = asked(&send(&mut s, Msg::SelectTab(Tab::Requests))).unwrap();
        assert!(
            fail(&mut s, g, kind).is_empty(),
            "a wrong password is not tried again"
        );
        assert!(s.account.is_some());
        assert!(
            asked(&send(&mut s, Msg::Refresh)).is_some(),
            "but the user may"
        );
    }
    assert!(timer(&answer(&mut s, generation, json!({ "rid": 2 }))).is_some());
    assert_eq!(s.qbit.sync.error, None);
}

#[test]
fn an_action_stays_busy_until_the_list_shows_it() {
    let (mut s, _) = listing();
    let fx = send(&mut s, Msg::Torrent(pause()));
    let [Effect::TorrentAct { generation, action }] = &fx[..] else {
        panic!("{fx:?}")
    };
    assert_eq!(*action, pause());
    assert!(send(&mut s, Msg::Torrent(pause())).is_empty(), "once");
    let done = |result| Msg::TorrentDone {
        generation: *generation,
        action: pause(),
        result,
    };
    let (waiting, after) = timer(&send(&mut s, done(Ok(())))).unwrap();
    assert!(after < 2000 && s.qbit.is_busy(&pause()));
    let (g, _) = asked(&tick(&mut s, waiting)).unwrap();
    answer(
        &mut s,
        g,
        json!({ "rid": 2, "torrents": { "a": { "state": "stoppedDL" } } }),
    );
    assert!(!s.qbit.is_busy(&pause()));

    send(&mut s, Msg::Torrent(pause()));
    send(
        &mut s,
        done(Err(AppError::new(ErrorKind::ServerRefused, "no", ""))),
    );
    assert!(!s.qbit.is_busy(&pause()) && s.notices.iter().any(|n| n.text == "no"));
}

#[test]
fn the_page_of_a_torrent_loads_its_files_and_closes_with_it() {
    let (mut s, mut waiting) = listing();
    let loads = |fx: &[Effect]| {
        fx.iter()
            .filter(|e| matches!(e, Effect::LoadTorrent { hash, .. } if hash == "a"))
            .count()
    };
    let page = Overlay::Torrent { hash: "a".into() };
    let fx = send(&mut s, Msg::Show(page.clone()));
    assert_eq!(loads(&fx), 1);
    let Some(Effect::LoadTorrent { generation, .. }) = fx.into_iter().next() else {
        panic!()
    };
    send(
        &mut s,
        Msg::TorrentLoaded {
            generation,
            hash: "a".into(),
            result: Ok(Default::default()),
            at: 1,
        },
    );
    let mut again = 0;
    for rid in 2..8 {
        let (g, _) = asked(&tick(&mut s, waiting)).unwrap();
        let fx = answer(&mut s, g, json!({ "rid": rid }));
        again += loads(&fx);
        waiting = timer(&fx).unwrap().0;
    }
    assert_eq!(again, 1, "one is still running, so no second");

    send(
        &mut s,
        Msg::Show(Overlay::ConfirmDeleteTorrent { hash: "a".into() }),
    );
    let delete = Action::Delete {
        hash: "a".into(),
        files: false,
    };
    send(&mut s, Msg::Torrent(delete));
    assert_eq!(s.nav.overlays, [page]);
    let (g, _) = asked(&tick(&mut s, waiting)).unwrap();
    answer(&mut s, g, json!({ "rid": 9, "torrents_removed": ["a"] }));
    assert!(s.nav.overlays.is_empty());
}

#[test]
fn another_server_or_none_starts_from_nothing() {
    let (mut s, waiting) = listing();
    let (old, _) = asked(&tick(&mut s, waiting)).unwrap();
    let fx = send(&mut s, Msg::Torrent(pause()));
    let [Effect::TorrentAct {
        generation: act, ..
    }] = fx[..]
    else {
        panic!()
    };
    let save = || Msg::SaveQbit {
        url: "x".into(),
        username: "u".into(),
        password: Secret("hunter22".into()),
    };
    let fx = send(&mut s, save());
    assert!(!format!("{fx:?}").contains("hunter22"));
    let Effect::SaveQbit { generation, .. } = fx[0] else {
        panic!()
    };
    let server = Server {
        version: "v5.3.2".into(),
        open: false,
    };
    let fx = send(
        &mut s,
        Msg::QbitSaved {
            generation,
            result: Ok((server, info())),
            at: 1,
        },
    );
    assert!(s.qbit.main.torrents.is_empty());
    let (new, rid) = asked(&fx).expect("the new one is asked at once");
    assert_eq!(rid, 0);
    answer(&mut s, old, full());
    assert!(s.qbit.main.torrents.is_empty(), "of the old server");
    send(
        &mut s,
        Msg::TorrentDone {
            generation: act,
            action: pause(),
            result: Err(AppError::new(ErrorKind::ServerRefused, "old", "")),
        },
    );
    assert!(s.notices.is_empty());
    answer(&mut s, new, full());
    assert_eq!(s.qbit.main.torrents.len(), 2);

    // A failed test keeps what works.
    let fx = send(&mut s, save());
    let Effect::SaveQbit { generation, .. } = fx[0] else {
        panic!()
    };
    let result = Err(AppError::new(ErrorKind::ServerRefused, "wrong", ""));
    send(
        &mut s,
        Msg::QbitSaved {
            generation,
            result,
            at: 1,
        },
    );
    assert!(s.qbit.config.is_some() && s.qbit.main.torrents.len() == 2);

    assert_eq!(send(&mut s, Msg::ForgetQbit), [Effect::ForgetQbit]);
    assert_eq!(s.qbit.config, None);
    assert!(send(&mut s, Msg::Refresh).is_empty());
}
