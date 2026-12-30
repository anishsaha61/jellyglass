//! Tables for the pure state machine: message in, state and effects out.

use jellyglass_app::{
    arr::{self, Service},
    core::{
        models::Item,
        playback::{Conversion, PlayerState, Report},
    },
    downloads::{Blocked, Event, Snapshot, Status},
    store::{PlaybackSession, Progress},
    *,
};

const RUNTIME: i64 = 60_000_000_000; // 100 min
const MIN: i64 = 60_000;

fn account() -> Account {
    Account {
        server_id: "srv".into(),
        server_url: "https://h".into(),
        server_name: "Home".into(),
        user_id: "u".into(),
        user_name: "n".into(),
    }
}

fn item(id: &str, kind: &str) -> Item {
    Item {
        id: id.into(),
        name: id.into(),
        type_name: kind.into(),
        run_time_ticks: Some(RUNTIME),
        ..Default::default()
    }
}

fn err(kind: ErrorKind) -> AppError {
    AppError::new(kind, "message", "detail")
}

/// Signed in, on screen, with nothing running.
fn ready_with(data: LocalData) -> (State, Vec<Effect>) {
    let mut s = State::default();
    assert_eq!(update(&mut s, Msg::Started), [Effect::LoadLocal]);
    update(&mut s, Msg::Shown);
    let fx = update(&mut s, Msg::Local(Box::new(data)));
    (s, fx)
}

fn ready() -> State {
    ready_with(LocalData {
        account: Some(account()),
        ..Default::default()
    })
    .0
}

fn fetch_gen(fx: &[Effect], want: &PageKey) -> u64 {
    let found = fx.iter().find_map(|e| match e {
        Effect::FetchPage {
            generation, key, ..
        } if key == want => Some(*generation),
        _ => None,
    });
    found.unwrap_or_else(|| panic!("no fetch of {want:?} in {fx:?}"))
}

fn show(s: &mut State, id: &str, page: Detail) -> Vec<Effect> {
    let key = PageKey::Item { id: id.into() };
    let fx = update(s, Msg::Open(Route::Item { id: id.into() }));
    let generation = fetch_gen(&fx, &key);
    update(
        s,
        Msg::PageLoaded {
            generation,
            key,
            result: Ok(PageData::Item(Box::new(page))),
            at: 1,
        },
    )
}

fn film(s: &mut State) {
    show(
        s,
        "m",
        Detail {
            item: item("m", "Movie"),
            ..Default::default()
        },
    );
}

fn job(item_id: &str, status: Status) -> Snapshot {
    Snapshot {
        id: format!("job-{item_id}"),
        server_id: "srv".into(),
        title: "t".into(),
        metadata: OfflineItem {
            segments: vec![],
            item: item(item_id, "Movie"),
            source_id: "src".into(),
        }
        .encode(),
        priority: 0,
        status,
        phase: None,
        blocked: None,
        downloaded: 0,
        total: None,
        bytes_per_second: 0,
        eta_seconds: None,
        connections: 0,
        retrying: false,
        error: None,
        media_path: (status == Status::Completed).then(|| "/x".into()),
        subtitles: vec![],
        added_at_ms: 0,
    }
}

fn session(id: &str, local: bool) -> PlaybackSession {
    PlaybackSession {
        id: id.into(),
        item_id: "m".into(),
        source_id: "src".into(),
        play_session_id: "ps".into(),
        local,
        position_ms: 0,
        audio_index: None,
        subtitle_index: None,
        updated_at: 1,
    }
}

fn at_ms(position_ms: i64) -> PlayerState {
    PlayerState {
        position_ms,
        ..Default::default()
    }
}

fn play(s: &mut State) -> Effect {
    update(
        s,
        Msg::Play {
            item_id: "m".into(),
            from: PlayFrom::Resume,
        },
    )
    .pop()
    .unwrap()
}

/// Start "m" and return the effects of the answer.
fn playing(s: &mut State, local: bool) -> Vec<Effect> {
    let Effect::Prepare { generation, .. } = play(s) else {
        panic!()
    };
    answer(s, generation, local)
}

fn answer(s: &mut State, generation: u64, local: bool) -> Vec<Effect> {
    let r = Prepared::Ready {
        session: session("p", local),
        duration_ms: Some(100 * MIN),
    };
    update(
        s,
        Msg::Prepared {
            generation,
            result: Ok(r),
        },
    )
}

fn player(s: &mut State, event: PlayerEvent, ms: i64, at: i64) -> Vec<Effect> {
    update(
        s,
        Msg::Player {
            session_id: "p".into(),
            event,
            state: at_ms(ms),
            at,
        },
    )
}

fn progress(ticks: i64, played: Option<bool>, at: i64) -> Progress {
    Progress {
        server_id: "srv".into(),
        user_id: "u".into(),
        item_id: "m".into(),
        position_ticks: ticks,
        played,
        occurred_at: at,
    }
}

// ---- pages ----------------------------------------------------------------------------------------

#[test]
fn cached_page_shows_first_and_survives_a_failed_refresh() {
    let (mut s, fx) = ready_with(LocalData {
        account: Some(account()),
        ..Default::default()
    });
    assert!(fx.contains(&Effect::ReadPage(PageKey::Home)));
    let generation = fetch_gen(&fx, &PageKey::Home);
    update(
        &mut s,
        Msg::PageCached {
            key: PageKey::Home,
            page: None,
        },
    );
    assert!(
        s.page(&PageKey::Home).unwrap().is_loading(),
        "a cache miss leaves the request alone"
    );
    let cached = PageData::Home(Home {
        resume: vec![item("a", "Movie")],
        ..Default::default()
    });
    update(
        &mut s,
        Msg::PageCached {
            key: PageKey::Home,
            page: Some((cached, 5)),
        },
    );
    assert_eq!(s.home().unwrap().resume[0].id, "a");
    update(
        &mut s,
        Msg::PageLoaded {
            generation,
            key: PageKey::Home,
            result: Err(err(ErrorKind::Offline)),
            at: 9,
        },
    );
    let load = s.page(&PageKey::Home).unwrap();
    assert!(load.value.is_some() && load.error.is_some() && !load.refreshing);
    assert_eq!(
        (load.fetched_at, s.connection),
        (Some(5), Connection::Offline)
    );
}

#[test]
fn late_cache_and_stale_answers_are_dropped() {
    let (mut s, fx) = ready_with(LocalData {
        account: Some(account()),
        ..Default::default()
    });
    let old = fetch_gen(&fx, &PageKey::Home);
    let home = |id| {
        PageData::Home(Home {
            resume: vec![item(id, "Movie")],
            ..Default::default()
        })
    };
    update(
        &mut s,
        Msg::PageLoaded {
            generation: old,
            key: PageKey::Home,
            result: Ok(home("new")),
            at: 9,
        },
    );
    update(
        &mut s,
        Msg::PageCached {
            key: PageKey::Home,
            page: Some((home("cached"), 5)),
        },
    );
    assert_eq!(s.home().unwrap().resume[0].id, "new");
    let newer = fetch_gen(&update(&mut s, Msg::Refresh), &PageKey::Home);
    update(
        &mut s,
        Msg::PageLoaded {
            generation: old,
            key: PageKey::Home,
            result: Ok(home("stale")),
            at: 9,
        },
    );
    assert!(s.page(&PageKey::Home).unwrap().refreshing);
    update(
        &mut s,
        Msg::PageLoaded {
            generation: newer,
            key: PageKey::Home,
            result: Ok(home("newest")),
            at: 9,
        },
    );
    assert_eq!(s.home().unwrap().resume[0].id, "newest");
}

#[test]
fn libraries_load_in_parts_without_duplicates() {
    let mut s = ready();
    let route = Route::Library {
        id: "l".into(),
        collection: Collection::Movies,
    };
    let key = s.page_key(&route);
    let generation = fetch_gen(&update(&mut s, Msg::Open(route)), &key);
    let part = |ids: &[&str]| Library {
        items: ids.iter().map(|i| item(i, "Movie")).collect(),
        total: 3,
    };
    update(
        &mut s,
        Msg::PageLoaded {
            generation,
            key: key.clone(),
            result: Ok(PageData::Library(part(&["a", "b"]))),
            at: 1,
        },
    );
    let fx = update(&mut s, Msg::LoadMore);
    let [Effect::FetchMore {
        generation,
        start: 2,
        ..
    }] = fx[..]
    else {
        panic!("{fx:?}")
    };
    assert!(update(&mut s, Msg::LoadMore).is_empty(), "one at a time");
    update(
        &mut s,
        Msg::MoreLoaded {
            generation,
            key: key.clone(),
            result: Ok(part(&["b", "c"])),
        },
    );
    let Some(PageData::Library(l)) = &s.page(&key).unwrap().value else {
        panic!()
    };
    assert_eq!(
        l.items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
        ["a", "b", "c"]
    );
    assert!(update(&mut s, Msg::LoadMore).is_empty(), "nothing left");
}

#[test]
fn search_waits_for_a_pause_in_typing() {
    let mut s = ready();
    let timer = |fx: Vec<Effect>| match fx[..] {
        [Effect::StartTimer { generation, .. }] => generation,
        _ => panic!("{fx:?}"),
    };
    let first = timer(update(&mut s, Msg::SearchInput("d".into())));
    let second = timer(update(&mut s, Msg::SearchInput("du".into())));
    assert!(update(
        &mut s,
        Msg::Timer {
            timer: Timer::Search,
            generation: first
        }
    )
    .is_empty());
    let fx = update(
        &mut s,
        Msg::Timer {
            timer: Timer::Search,
            generation: second,
        },
    );
    assert!(matches!(&fx[..], [Effect::Search { term, .. }] if term == "du"));
    update(&mut s, Msg::SearchInput(" ".into()));
    assert_eq!(s.search.results, Load::default());
}

// ---- navigation -----------------------------------------------------------------------------------

#[test]
fn back_closes_overlay_then_page_then_goes_home_then_leaves() {
    let mut s = ready();
    update(&mut s, Msg::SelectTab(Tab::Search));
    update(&mut s, Msg::Open(Route::Item { id: "m".into() }));
    update(&mut s, Msg::Show(Overlay::ConfirmSignOut));
    update(&mut s, Msg::Back);
    assert!(s.nav.overlays.is_empty() && s.nav.top().is_some());
    update(&mut s, Msg::Back);
    assert!(s.nav.top().is_none() && s.nav.tab == Tab::Search);
    assert!(!update(&mut s, Msg::Back).contains(&Effect::MoveToBack));
    assert_eq!(s.nav.tab, Tab::Home);
    assert_eq!(update(&mut s, Msg::Back), [Effect::MoveToBack]);
}

#[test]
fn navigation_is_saved_without_overlays_and_restored() {
    let mut s = ready();
    update(&mut s, Msg::Open(Route::Item { id: "m".into() }));
    update(&mut s, Msg::Show(Overlay::ConfirmSignOut));
    let fx = update(&mut s, Msg::Hidden);
    let [Effect::SaveNav(nav)] = &fx[..] else {
        panic!("{fx:?}")
    };
    let text = serde_json::to_string(nav).unwrap();
    let nav: Nav = serde_json::from_str(&text).unwrap();
    assert!(nav.overlays.is_empty());
    let (_, fx) = ready_with(LocalData {
        account: Some(account()),
        nav,
        ..Default::default()
    });
    fetch_gen(&fx, &PageKey::Item { id: "m".into() });
}

// ---- account --------------------------------------------------------------------------------------

#[test]
fn login_flow_and_wrong_password() {
    let (mut s, _) = ready_with(LocalData::default());
    let fx = update(
        &mut s,
        Msg::Connect {
            address: "nas".into(),
        },
    );
    let [Effect::Discover { generation, .. }] = fx[..] else {
        panic!()
    };
    let server = ServerFound {
        id: "srv".into(),
        url: "http://nas".into(),
        name: "Home".into(),
        version: "12.4.0".into(),
    };
    assert!(!server.is_encrypted());
    update(
        &mut s,
        Msg::Discovered {
            generation,
            result: Ok(server),
        },
    );
    let login = |s: &mut State| match update(
        s,
        Msg::Login {
            user: "n".into(),
            password: Secret("hunter22".into()),
        },
    )
    .pop()
    {
        Some(e @ Effect::Login { generation, .. }) => {
            assert!(!format!("{e:?}").contains("hunter22"));
            generation
        }
        e => panic!("{e:?}"),
    };
    let generation = login(&mut s);
    update(
        &mut s,
        Msg::LoggedIn {
            generation,
            result: Err(err(ErrorKind::SignedOut)),
        },
    );
    assert_eq!(
        s.login.error.as_ref().unwrap().message,
        "Wrong user name or password."
    );
    assert!(s.login.server.is_some() && s.account.is_none());
    let generation = login(&mut s);
    let fx = update(
        &mut s,
        Msg::LoggedIn {
            generation,
            result: Ok(account()),
        },
    );
    assert!(fx.contains(&Effect::LoadOutbox));
    fetch_gen(&fx, &PageKey::Home);
}

#[test]
fn an_expired_session_keeps_pages_and_progress() {
    let mut s = ready();
    film(&mut s);
    update(
        &mut s,
        Msg::SetWatched {
            item_id: "m".into(),
            watched: true,
            at: 5,
        },
    );
    let generation = fetch_gen(
        &update(&mut s, Msg::Refresh),
        &PageKey::Item { id: "m".into() },
    );
    let key = PageKey::Item { id: "m".into() };
    let fx = update(
        &mut s,
        Msg::PageLoaded {
            generation,
            key,
            result: Err(err(ErrorKind::SignedOut)),
            at: 9,
        },
    );
    assert!(fx.contains(&Effect::SignOut {
        account: account(),
        forget: false
    }));
    assert!(s.account.is_none() && s.item("m").is_some() && s.pending.len() == 1);
    assert_eq!(s.login.expired, Some(account()));
    // Late answers of the old session change nothing.
    assert!(update(
        &mut s,
        Msg::PlayedSet {
            item_id: "x".into(),
            result: Err(err(ErrorKind::SignedOut))
        }
    )
    .is_empty());
}

#[test]
fn signing_out_forgets_the_user_and_asks_about_downloads() {
    let (mut s, _) = ready_with(LocalData {
        account: Some(account()),
        jobs: vec![job("m", Status::Completed)],
        ..Default::default()
    });
    film(&mut s);
    let fx = update(
        &mut s,
        Msg::SignOut {
            delete_downloads: false,
        },
    );
    assert_eq!(
        fx,
        [Effect::SignOut {
            account: account(),
            forget: true
        }]
    );
    assert!(s.pages.is_empty() && s.local_copy("m").is_some());
    let mut s = ready_with(LocalData {
        account: Some(account()),
        jobs: vec![job("m", Status::Completed)],
        ..Default::default()
    })
    .0;
    let fx = update(
        &mut s,
        Msg::SignOut {
            delete_downloads: true,
        },
    );
    assert!(fx.contains(&Effect::Download(DownloadCmd::Delete("job-m".into()))));
}

// ---- watched state and sync -------------------------------------------------------------------------

#[test]
fn marking_watched_is_optimistic_and_goes_through_the_outbox() {
    let mut s = ready();
    film(&mut s);
    let fx = update(
        &mut s,
        Msg::SetWatched {
            item_id: "m".into(),
            watched: true,
            at: 5,
        },
    );
    assert_eq!(fx, [Effect::SaveProgress(progress(0, Some(true), 5))]);
    assert!(s.item("m").unwrap().user_data.played);
    let fx = update(&mut s, Msg::ProgressSaved(Ok(())));
    let [Effect::SyncOutbox { generation }] = fx[..] else {
        panic!("{fx:?}")
    };

    // A page fetched before the sync finished still says "unwatched": keep showing ours.
    film_reload(&mut s, false);
    assert!(s.item("m").unwrap().user_data.played);

    let fx = update(
        &mut s,
        Msg::Synced {
            generation,
            settled: vec![("m".into(), 5)],
            result: Ok(()),
        },
    );
    assert!(s.pending.is_empty());
    fetch_gen(&fx, &PageKey::Item { id: "m".into() });
}

fn film_reload(s: &mut State, played: bool) {
    let key = PageKey::Item { id: "m".into() };
    let generation = fetch_gen(&update(s, Msg::Refresh), &key);
    let mut i = item("m", "Movie");
    i.user_data.played = played;
    update(
        s,
        Msg::PageLoaded {
            generation,
            key,
            result: Ok(PageData::Item(Box::new(Detail {
                item: i,
                ..Default::default()
            }))),
            at: 1,
        },
    );
}

#[test]
fn a_change_during_a_sync_stays_pending_and_syncs_next() {
    let mut s = ready();
    film(&mut s);
    update(
        &mut s,
        Msg::SetWatched {
            item_id: "m".into(),
            watched: true,
            at: 5,
        },
    );
    let [Effect::SyncOutbox { generation }] = update(&mut s, Msg::ProgressSaved(Ok(())))[..] else {
        panic!()
    };
    update(
        &mut s,
        Msg::SetWatched {
            item_id: "m".into(),
            watched: false,
            at: 6,
        },
    );
    assert!(update(&mut s, Msg::ProgressSaved(Ok(()))).is_empty());
    let fx = update(
        &mut s,
        Msg::Synced {
            generation,
            settled: vec![("m".into(), 5)],
            result: Ok(()),
        },
    );
    assert_eq!(s.pending["m"], progress(0, Some(false), 6));
    assert!(fx.iter().any(|e| matches!(e, Effect::SyncOutbox { .. })));
}

#[test]
fn offline_progress_waits_for_the_server_to_come_back() {
    let mut s = ready();
    film(&mut s);
    s.connection = Connection::Offline;
    update(
        &mut s,
        Msg::SetWatched {
            item_id: "m".into(),
            watched: true,
            at: 5,
        },
    );
    assert!(update(&mut s, Msg::ProgressSaved(Ok(()))).is_empty());
    let fx = update(&mut s, Msg::NetworkAvailable);
    let generation = fx
        .iter()
        .find_map(|e| {
            if let Effect::SyncOutbox { generation } = e {
                Some(*generation)
            } else {
                None
            }
        })
        .unwrap();
    update(
        &mut s,
        Msg::Synced {
            generation,
            settled: vec![],
            result: Err(err(ErrorKind::Offline)),
        },
    );
    assert_eq!((s.pending.len(), s.connection), (1, Connection::Offline));
    // Any answer from the server is a sign of life.
    let key = PageKey::Item { id: "m".into() };
    let generation = fx
        .iter()
        .find_map(|e| {
            if let Effect::FetchPage { generation, .. } = e {
                Some(*generation)
            } else {
                None
            }
        })
        .unwrap();
    let page = PageData::Item(Box::new(Detail {
        item: item("m", "Movie"),
        ..Default::default()
    }));
    let fx = update(
        &mut s,
        Msg::PageLoaded {
            generation,
            key,
            result: Ok(page),
            at: 9,
        },
    );
    assert!(fx.iter().any(|e| matches!(e, Effect::SyncOutbox { .. })));
}

#[test]
fn whole_series_are_marked_by_the_server_only() {
    let mut s = ready();
    let episode = Item {
        series_id: Some("s".into()),
        ..item("e", "Episode")
    };
    show(
        &mut s,
        "s",
        Detail {
            item: item("s", "Series"),
            next_up: Some(episode),
            ..Default::default()
        },
    );
    let fx = update(
        &mut s,
        Msg::SetWatched {
            item_id: "s".into(),
            watched: true,
            at: 5,
        },
    );
    assert_eq!(
        fx,
        [Effect::SetPlayed {
            item_id: "s".into(),
            played: true
        }]
    );
    assert!(s.item("e").unwrap().user_data.played);
    s.connection = Connection::Offline;
    assert!(update(
        &mut s,
        Msg::SetWatched {
            item_id: "s".into(),
            watched: false,
            at: 6
        }
    )
    .is_empty());
    assert_eq!(s.notices.last().unwrap().level, Level::Error);
}

// ---- playback -------------------------------------------------------------------------------------

#[test]
fn a_finished_download_is_played_even_when_signed_out() {
    let data = LocalData {
        jobs: vec![job("m", Status::Completed)],
        ..Default::default()
    };
    let (mut s, _) = ready_with(data);
    assert!(
        matches!(play(&mut s), Effect::Prepare { local: Some(j), start_ms: Some(0), .. } if j == "job-m")
    );
    let (mut s, _) = ready_with(LocalData {
        jobs: vec![job("m", Status::Running)],
        ..Default::default()
    });
    update(
        &mut s,
        Msg::Play {
            item_id: "m".into(),
            from: PlayFrom::Resume,
        },
    );
    assert!(s.preparing.is_none());
}

#[test]
fn a_missing_local_file_falls_back_to_the_server() {
    let (mut s, _) = ready_with(LocalData {
        account: Some(account()),
        jobs: vec![job("m", Status::Completed)],
        ..Default::default()
    });
    let Effect::Prepare { generation, .. } = play(&mut s) else {
        panic!()
    };
    let fx = update(
        &mut s,
        Msg::Prepared {
            generation,
            result: Err(err(ErrorKind::NotFound)),
        },
    );
    assert!(matches!(fx[..], [Effect::Prepare { local: None, .. }]));
}

#[test]
fn a_stream_is_reported_and_its_session_dropped_once_the_server_knows() {
    let mut s = ready();
    film(&mut s);
    assert_eq!(
        playing(&mut s, false),
        [Effect::StartPlayer {
            session: session("p", false),
            already_open: false
        }]
    );
    let reports = |fx: &[Effect]| {
        fx.iter()
            .filter_map(|e| {
                if let Effect::Report { report, .. } = e {
                    Some(*report)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        reports(&player(&mut s, PlayerEvent::Started, 0, 10)),
        [Report::Start]
    );
    let fx = player(&mut s, PlayerEvent::Progress, 50 * MIN, 20);
    assert!(
        matches!(&fx[0], Effect::SavePlayback(p) if p.position_ms == 50 * MIN && p.updated_at == 20),
        "on disk before the network"
    );
    assert_eq!(reports(&fx), [Report::Progress]);
    assert_eq!(
        reports(&player(&mut s, PlayerEvent::Stopped, 51 * MIN, 30)),
        [Report::Stop]
    );
    assert!(s.playing.is_none());
    let fx = update(
        &mut s,
        Msg::StopReported {
            session_id: "p".into(),
            result: Ok(()),
        },
    );
    assert_eq!(
        fx[0],
        Effect::FinishPlayback {
            session_id: "p".into(),
            progress: None
        }
    );
    assert!(s.pending.is_empty());
    assert!(
        player(&mut s, PlayerEvent::Progress, 1, 40).is_empty(),
        "late events are ignored"
    );
}

#[test]
fn a_lost_stop_report_goes_to_the_outbox() {
    let mut s = ready();
    film(&mut s);
    playing(&mut s, false);
    player(&mut s, PlayerEvent::Stopped, 50 * MIN, 30);
    let fx = update(
        &mut s,
        Msg::StopReported {
            session_id: "p".into(),
            result: Err(err(ErrorKind::Offline)),
        },
    );
    assert_eq!(
        fx,
        [Effect::FinishPlayback {
            session_id: "p".into(),
            progress: Some(progress(30_000_000_000, None, 30))
        }]
    );
    assert_eq!(s.item("m").unwrap().progress(), Some(0.5));
    assert!(
        matches!(play(&mut s), Effect::Prepare { start_ms: Some(ms), .. } if ms == 50 * MIN),
        "resumes from what only we know"
    );
}

#[test]
fn local_plays_write_one_judged_outbox_row() {
    for (stopped_at, want) in [
        (2 * MIN, None),
        (50 * MIN, Some(progress(30_000_000_000, None, 30))),
        (95 * MIN, Some(progress(0, Some(true), 30))),
    ] {
        let (mut s, _) = ready_with(LocalData {
            account: Some(account()),
            jobs: vec![job("m", Status::Completed)],
            ..Default::default()
        });
        playing(&mut s, true);
        let fx = player(&mut s, PlayerEvent::Progress, MIN, 20);
        assert!(
            matches!(fx[..], [Effect::SavePlayback(_)]),
            "nothing to report"
        );
        let fx = player(&mut s, PlayerEvent::Stopped, stopped_at, 30);
        assert_eq!(
            fx[1..],
            [Effect::FinishPlayback {
                session_id: "p".into(),
                progress: want
            }]
        );
    }
}

#[test]
fn a_player_in_a_small_window_makes_room_for_the_next() {
    let mut s = ready();
    film(&mut s);
    playing(&mut s, false);
    player(&mut s, PlayerEvent::Progress, 7 * MIN, 20);
    let play = Msg::Play {
        item_id: "m".into(),
        from: PlayFrom::Resume,
    };
    let fx = update(&mut s, play);
    assert!(fx.iter().any(|e| matches!(e, Effect::Report { session_id, report: Report::Stop, state } if session_id == "p" && state.position_ms == 7 * MIN)));
    assert!(fx.contains(&Effect::ClosePlayer {
        session_id: "p".into()
    }));
    assert!(
        matches!(fx.last(), Some(Effect::Prepare { start_ms: Some(ms), .. }) if *ms == 7 * MIN)
    );
    assert!(s.playing.is_none());
}

#[test]
fn undecodable_media_climbs_the_ladder_and_asks_before_video_conversion() {
    let mut s = ready();
    film(&mut s);
    playing(&mut s, false);
    let state = PlayerState {
        position_ms: 5 * MIN,
        audio_index: Some(2),
        ..Default::default()
    };
    let failed = |s: &mut State| {
        update(
            s,
            Msg::Player {
                session_id: "p".into(),
                event: PlayerEvent::Failed(PlayerFailure::Decoder),
                state,
                at: 9,
            },
        )
    };
    let fx = failed(&mut s);
    assert!(fx.contains(&Effect::ClosePlayer {
        session_id: "p".into()
    }));
    let Some(Effect::Prepare {
        generation,
        conversion: Conversion::Audio,
        start_ms,
        tracks,
        ..
    }) = fx.last()
    else {
        panic!("{fx:?}")
    };
    assert_eq!((*start_ms, tracks.audio), (Some(5 * MIN), Some(2)));
    answer(&mut s, *generation, false);
    let fx = failed(&mut s);
    assert!(
        !fx.iter().any(|e| matches!(e, Effect::Prepare { .. })),
        "must ask first"
    );
    assert!(matches!(
        s.nav.overlays.last(),
        Some(Overlay::AskVideoConversion { .. })
    ));
    let fx = update(&mut s, Msg::AllowVideoConversion);
    let [Effect::Prepare {
        generation,
        conversion: Conversion::Video,
        ..
    }] = fx[..]
    else {
        panic!("{fx:?}")
    };
    answer(&mut s, generation, false);
    failed(&mut s);
    assert!(
        s.preparing.is_none() && s.nav.overlays.is_empty(),
        "end of the ladder"
    );
}

#[test]
fn a_server_that_wants_to_convert_video_is_not_obeyed_silently() {
    let mut s = ready();
    let Effect::Prepare { generation, .. } = play(&mut s) else {
        panic!()
    };
    assert!(update(
        &mut s,
        Msg::Prepared {
            generation,
            result: Ok(Prepared::NeedsVideoConversion)
        }
    )
    .is_empty());
    update(&mut s, Msg::CloseOverlay);
    assert!(
        update(&mut s, Msg::AllowVideoConversion).is_empty(),
        "nothing to allow any more"
    );
}

#[test]
fn switching_tracks_in_a_converted_stream_reopens_it() {
    let mut s = ready();
    playing(&mut s, false);
    let state = PlayerState {
        position_ms: 7 * MIN,
        audio_index: Some(3),
        ..Default::default()
    };
    let fx = update(
        &mut s,
        Msg::Player {
            session_id: "p".into(),
            event: PlayerEvent::SwitchTrack,
            state,
            at: 9,
        },
    );
    assert!(
        matches!(fx.last(), Some(Effect::Prepare { start_ms: Some(ms), tracks: Tracks { audio: Some(3), .. }, .. }) if *ms == 7 * MIN)
    );
    assert!(fx.iter().any(|e| matches!(
        e,
        Effect::Report {
            report: Report::Stop,
            ..
        }
    )));
}

// ---- process death ----------------------------------------------------------------------------------

fn killed(local: bool) -> LocalData {
    let left = PlaybackSession {
        position_ms: 50 * MIN,
        updated_at: 30,
        ..session("p", local)
    };
    let jobs = if local {
        vec![job("m", Status::Completed)]
    } else {
        vec![]
    };
    LocalData {
        account: Some(account()),
        playbacks: vec![left],
        jobs,
        ..Default::default()
    }
}

#[test]
fn a_killed_playback_is_queued_at_the_next_start() {
    let (mut s, fx) = ready_with(killed(true));
    assert!(fx.contains(&Effect::SaveProgress(progress(30_000_000_000, None, 30))));
    let fx = update(
        &mut s,
        Msg::Timer {
            timer: Timer::DiscardInterrupted,
            generation: 0,
        },
    );
    assert_eq!(
        fx,
        [Effect::FinishPlayback {
            session_id: "p".into(),
            progress: None
        }]
    );
}

#[test]
fn a_restored_player_gets_its_playback_back() {
    let restored = || Msg::PlayerRestored {
        session_id: "p".into(),
    };
    // Whether it asks before or after the saved data was read.
    let (mut early, _) = (State::default(), ());
    assert!(update(&mut early, restored()).is_empty());
    let fx_early = update(&mut early, Msg::Local(Box::new(killed(false))));
    let (mut late, _) = ready_with(killed(false));
    let fx_late = update(&mut late, restored());
    for (mut s, fx) in [(early, fx_early), (late, fx_late)] {
        let generation = fx.iter().find_map(|e| match e {
            Effect::Prepare {
                generation,
                start_ms: Some(ms),
                session_id: Some(id),
                ..
            } if *ms == 50 * MIN && id == "p" => Some(*generation),
            _ => None,
        });
        let fx = answer(&mut s, generation.expect("prepare"), false);
        assert!(matches!(
            fx[..],
            [Effect::StartPlayer {
                already_open: true,
                ..
            }]
        ));
        assert!(update(
            &mut s,
            Msg::Timer {
                timer: Timer::DiscardInterrupted,
                generation: 0
            }
        )
        .is_empty());
    }
}

#[test]
fn a_player_that_cannot_be_restored_is_closed() {
    let mut s = ready();
    let fx = update(
        &mut s,
        Msg::PlayerRestored {
            session_id: "gone".into(),
        },
    );
    assert_eq!(
        fx,
        [Effect::ClosePlayer {
            session_id: "gone".into()
        }]
    );
    let (mut s, _) = ready_with(killed(false));
    let fx = update(
        &mut s,
        Msg::PlayerRestored {
            session_id: "p".into(),
        },
    );
    let [Effect::Prepare { generation, .. }] = fx[..] else {
        panic!("{fx:?}")
    };
    let fx = update(
        &mut s,
        Msg::Prepared {
            generation,
            result: Err(err(ErrorKind::Offline)),
        },
    );
    assert_eq!(
        fx[0],
        Effect::ClosePlayer {
            session_id: "p".into()
        }
    );
    assert_eq!(s.nav.top(), Some(&Route::Item { id: "m".into() }));
}

// ---- downloads --------------------------------------------------------------------------------------

fn jobs(jobs: Vec<Snapshot>, idle: bool) -> Msg {
    Msg::Jobs {
        jobs,
        issues: vec![],
        idle,
    }
}

#[test]
fn the_service_runs_exactly_while_there_is_work() {
    let mut s = ready();
    let mut queued = job("m", Status::Queued);
    queued.blocked = Some(Blocked::EngineDisabled);
    assert_eq!(
        update(&mut s, jobs(vec![queued.clone()], true)),
        [
            Effect::DownloadService(true),
            Effect::SyncArtwork(vec![]) // this film has no pictures
        ]
    );
    assert!(
        update(&mut s, jobs(vec![queued.clone()], true)).is_empty(),
        "asked once"
    );
    assert_eq!(
        update(&mut s, Msg::DownloadServiceStarted),
        [Effect::Download(DownloadCmd::Enable(true))]
    );
    assert!(
        update(&mut s, jobs(vec![queued], true)).is_empty(),
        "a list from before the engine was enabled"
    );
    // Idle may be outdated, so the engine is asked first.
    assert_eq!(
        update(&mut s, Msg::DownloadEvent(Event::Idle)),
        [Effect::Download(DownloadCmd::Refresh)]
    );
    let fx = update(&mut s, jobs(vec![job("m", Status::Completed)], true));
    assert_eq!(
        fx,
        [
            Effect::Download(DownloadCmd::Enable(false)),
            Effect::DownloadService(false)
        ]
    );
}

#[test]
fn after_the_time_limit_downloads_wait_for_the_app_to_open() {
    let mut s = ready();
    update(&mut s, jobs(vec![job("m", Status::Running)], false));
    update(&mut s, Msg::DownloadServiceStarted);
    update(&mut s, Msg::Hidden);
    assert_eq!(
        update(&mut s, Msg::DownloadServiceStopped(ServiceStop::TimeLimit)),
        [Effect::Download(DownloadCmd::Enable(false))]
    );
    assert!(update(&mut s, jobs(vec![job("m", Status::Queued)], true)).is_empty());
    assert_eq!(s.downloads.stopped, Some(ServiceStop::TimeLimit));
    update(&mut s, Msg::Shown);
    assert!(update(&mut s, jobs(vec![job("m", Status::Queued)], true))
        .contains(&Effect::DownloadService(true)));
}

#[test]
fn a_download_is_added_once() {
    let mut s = ready();
    let add = || Msg::AddDownload {
        item_id: "m".into(),
    };
    assert_eq!(
        update(&mut s, add()),
        [Effect::AddDownload {
            item_id: "m".into()
        }]
    );
    assert!(update(&mut s, add()).is_empty());
    update(
        &mut s,
        Msg::DownloadAdded {
            item_id: "m".into(),
            result: Err(err(ErrorKind::Offline)),
        },
    );
    assert_eq!(update(&mut s, add()).len(), 1, "can be tried again");
    update(
        &mut s,
        Msg::DownloadEvent(Event::Changed {
            job: Box::new(job("m", Status::Queued)),
        }),
    );
    update(
        &mut s,
        Msg::DownloadAdded {
            item_id: "m".into(),
            result: Ok(()),
        },
    );
    assert!(update(&mut s, add()).is_empty());
    update(
        &mut s,
        Msg::DownloadEvent(Event::Removed { id: "job-m".into() }),
    );
    assert!(s.downloads.jobs.is_empty() && s.downloads.items.is_empty());
}

// ---- Sonarr and Radarr ------------------------------------------------------------------------------

fn with_radarr() -> State {
    let info = ArrInfo {
        url: "https://r".into(),
        encrypted: true,
    };
    ready_with(LocalData {
        account: Some(account()),
        radarr: Some(info),
        ..Default::default()
    })
    .0
}

fn search_command() -> Msg {
    Msg::Arr(
        Service::Radarr,
        ArrAction::Command(arr::Command::MoviesSearch(vec![1])),
    )
}

fn arr_gen(fx: &[Effect]) -> u64 {
    fx.iter()
        .find_map(|e| {
            if let Effect::ArrFetch { generation, .. } = e {
                Some(*generation)
            } else {
                None
            }
        })
        .expect("arr fetch")
}

#[test]
fn double_taps_send_one_request_and_failures_can_be_retried() {
    let mut s = with_radarr();
    let fx = update(&mut s, search_command());
    let [Effect::ArrAct { action, .. }] = &fx[..] else {
        panic!("{fx:?}")
    };
    assert!(update(&mut s, search_command()).is_empty());
    let done = |r| Msg::ArrDone {
        service: Service::Radarr,
        action: action.clone(),
        result: r,
    };
    update(&mut s, done(Err(err(ErrorKind::ServerRefused))));
    assert_eq!(update(&mut s, search_command()).len(), 1);
    update(&mut s, done(Ok(())));
    assert!(update(&mut s, search_command()).is_empty(), "already sent");
}

#[test]
fn requests_are_refused_while_the_server_is_away_not_queued() {
    let mut s = with_radarr();
    assert!(s
        .requests
        .blocked(Service::Sonarr)
        .unwrap()
        .contains("not set up"));
    update(&mut s, Msg::OpenSection(Section::Missing));
    let generation = arr_gen(
        &update(&mut s, Msg::Refresh)
            .into_iter()
            .chain(update(&mut s, Msg::OpenSection(Section::Missing)))
            .collect::<Vec<_>>(),
    );
    let fail = Msg::ArrLoaded {
        generation,
        service: Service::Radarr,
        query: ArrQuery::Missing,
        result: Err(err(ErrorKind::Offline)),
        at: 1,
    };
    update(&mut s, fail);
    assert!(update(&mut s, search_command()).is_empty());
    assert_eq!(
        s.connection,
        Connection::Unknown,
        "says nothing about Jellyfin"
    );
    let generation = arr_gen(&update(&mut s, Msg::OpenSection(Section::Missing)));
    let ok = ArrData::Missing(arr::Missing {
        items: vec![],
        total: 0,
        truncated: false,
    });
    update(
        &mut s,
        Msg::ArrLoaded {
            generation,
            service: Service::Radarr,
            query: ArrQuery::Missing,
            result: Ok(ok),
            at: 1,
        },
    );
    assert_eq!(update(&mut s, search_command()).len(), 1);
}

#[test]
fn a_wrong_api_key_does_not_sign_out_of_jellyfin() {
    let mut s = with_radarr();
    let generation = arr_gen(&update(&mut s, Msg::OpenSection(Section::Missing)));
    // Even if the error were mislabelled.
    let result = Err(err(ErrorKind::SignedOut));
    let fx = update(
        &mut s,
        Msg::ArrLoaded {
            generation,
            service: Service::Radarr,
            query: ArrQuery::Missing,
            result,
            at: 1,
        },
    );
    assert!(fx.is_empty() && s.account.is_some());
}

#[test]
fn the_queue_is_polled_only_while_visible() {
    let mut s = with_radarr();
    update(&mut s, Msg::SelectTab(Tab::Requests));
    let fx = update(&mut s, Msg::OpenSection(Section::Queue));
    let tick = |fx: &[Effect]| {
        fx.iter().find_map(|e| {
            if let Effect::StartTimer {
                timer: Timer::QueuePoll,
                generation,
                ..
            } = e
            {
                Some(*generation)
            } else {
                None
            }
        })
    };
    arr_gen(&fx);
    let first = tick(&fx).unwrap();
    let fx = update(
        &mut s,
        Msg::Timer {
            timer: Timer::QueuePoll,
            generation: first,
        },
    );
    assert!(
        !fx.iter().any(|e| matches!(e, Effect::ArrFetch { .. })),
        "the previous answer is still due"
    );
    let second = tick(&fx).unwrap();
    assert!(
        update(
            &mut s,
            Msg::Timer {
                timer: Timer::QueuePoll,
                generation: first
            }
        )
        .is_empty(),
        "one chain of timers"
    );
    update(&mut s, Msg::Hidden);
    assert!(update(
        &mut s,
        Msg::Timer {
            timer: Timer::QueuePoll,
            generation: second
        }
    )
    .is_empty());
    assert!(tick(&update(&mut s, Msg::Shown)).is_some());
}

#[test]
fn releases_of_another_film_never_show() {
    let mut s = with_radarr();
    let find = |s: &mut State, movie_id| {
        let target = arr::ReleaseTarget::Movie { movie_id };
        (
            target,
            arr_gen(&update(
                s,
                Msg::FindReleases {
                    target,
                    title: "t".into(),
                },
            )),
        )
    };
    let (one, generation) = find(&mut s, 1);
    let (two, _) = find(&mut s, 2);
    let late = Msg::ArrLoaded {
        generation,
        service: Service::Radarr,
        query: ArrQuery::Releases(one),
        result: Err(err(ErrorKind::Offline)),
        at: 1,
    };
    update(&mut s, late);
    let (target, load) = s.requests.releases.as_ref().unwrap();
    assert!(*target == two && load.refreshing && load.error.is_none());
    assert_eq!(
        s.requests.blocked(Service::Radarr),
        None,
        "a slow search is not an unreachable server"
    );
}

#[test]
fn a_failed_test_keeps_the_working_setup() {
    let mut s = with_radarr();
    let save = || Msg::SaveArr {
        service: Service::Radarr,
        url: "http://new".into(),
        api_key: Secret("k".into()),
    };
    let [Effect::SaveArr { generation, .. }] = update(&mut s, save())[..] else {
        panic!()
    };
    update(
        &mut s,
        Msg::ArrSaved {
            generation,
            service: Service::Radarr,
            result: Err(err(ErrorKind::ServerRefused)),
            at: 1,
        },
    );
    assert_eq!(s.requests.radarr.config.as_ref().unwrap().url, "https://r");
    assert!(s.requests.radarr.test.error.is_some());
}

#[test]
fn repeated_notices_do_not_pile_up() {
    let mut s = ready();
    for _ in 0..3 {
        update(&mut s, Msg::Failed(err(ErrorKind::Platform)));
    }
    assert_eq!(s.notices.len(), 1);
    let id = s.notices[0].id;
    update(&mut s, Msg::DismissNotice(id));
    assert!(s.notices.is_empty());
}

#[test]
fn a_series_opens_on_the_season_being_watched_and_remembers_another_choice() {
    let mut s = ready();
    let season = |id: &str, n| Item {
        index_number: Some(n),
        ..item(id, "Season")
    };
    let page = |next: Option<&str>| Detail {
        item: item("show", "Series"),
        seasons: vec![season("s0", 0), season("s1", 1), season("s2", 2)],
        next_up: next.map(|n| Item {
            season_id: Some(n.into()),
            ..item("e", "Episode")
        }),
        ..Default::default()
    };
    let key = |id: &str| PageKey::Season {
        series_id: "show".into(),
        season_id: id.into(),
    };
    let fx = show(&mut s, "show", page(None));
    fetch_gen(&fx, &key("s1")); // not Specials
    assert_eq!(s.season_page(), Some(key("s1")));

    let fx = update(
        &mut s,
        Msg::SelectSeason {
            series_id: "show".into(),
            season_id: "s0".into(),
        },
    );
    fetch_gen(&fx, &key("s0"));
    show(&mut s, "show", page(Some("s2")));
    assert_eq!(s.season_page(), Some(key("s0")), "the choice stays");

    s.seasons.clear();
    show(&mut s, "show", page(Some("s2")));
    assert_eq!(s.season_page(), Some(key("s2")));
}

#[test]
fn the_notification_sums_up_unfinished_downloads() {
    let mut d = Downloads::default();
    assert_eq!(d.summary().active, 0);
    let mut running = job("a", Status::Running);
    (running.downloaded, running.total, running.bytes_per_second) = (100, Some(1000), 50);
    let mut queued = job("b", Status::Queued);
    (queued.downloaded, queued.total) = (0, Some(1000));
    d.jobs = vec![queued, job("c", Status::Completed), running];
    let s = d.summary();
    assert_eq!((s.active, s.downloaded, s.total), (2, 100, 2000));
    assert_eq!((s.bytes_per_second, s.eta_seconds), (50, Some(38)));
    d.jobs[0].total = None;
    assert_eq!((d.summary().total, d.summary().eta_seconds), (0, None));
}
