//! The state machine. Split by subject; every function here is pure.

mod app_update;
mod downloads;
mod playback;
mod qbit;
mod requests;
mod seerr;

use crate::{
    error::{AppError, ErrorKind},
    msg::*,
    nav::{Back, Nav, Overlay, Tab},
    state::*,
};
use jellyglass_core::models::Item;
use jellyglass_store::Progress;

type Fx = Vec<Effect>;

const PAGE_SIZE: usize = 60;
const PAGES_IN_MEMORY: usize = 60;
const SEARCH_DELAY_MS: u64 = 300;

pub fn update(state: &mut State, msg: Msg) -> Vec<Effect> {
    let mut fx = Vec::new();
    step(state, msg, &mut fx);
    qbit::follow(state, &mut fx);
    fx
}

fn step(s: &mut State, msg: Msg, fx: &mut Fx) {
    match msg {
        // ---- process and lifecycle
        Msg::Started => fx.push(Effect::LoadLocal),
        Msg::Local(data) => local(s, *data, fx),
        Msg::Shown => {
            s.visible = true;
            s.downloads.stopped = None; // opening the app renews Android's time budget
            if s.ready {
                fx.push(Effect::Download(DownloadCmd::Refresh));
                refresh(s, fx);
                sync(s, true, fx);
                app_update::shown(s, fx);
            }
        }
        Msg::Hidden => {
            s.visible = false;
            fx.push(Effect::SaveNav(s.nav.clone()));
        }
        Msg::NetworkAvailable => {
            fx.push(Effect::Download(DownloadCmd::NetworkAvailable));
            if s.visible && s.connection != Connection::Online {
                refresh(s, fx);
            }
            sync(s, true, fx);
        }

        // ---- signing in and out
        Msg::Connect { address } => {
            let generation = begin_login(s);
            s.login.server = None;
            fx.push(Effect::Discover {
                generation,
                address,
            });
        }
        Msg::Discovered { generation, result } => {
            if let Some(server) = end_login(s, generation, result) {
                s.login.server = Some(server);
            }
        }
        Msg::Login { user, password } => {
            if let Some(server) = s.login.server.clone() {
                let generation = begin_login(s);
                fx.push(Effect::Login {
                    generation,
                    server,
                    user,
                    password,
                });
            }
        }
        Msg::LoggedIn { generation, result } => {
            if let Some(account) = end_login(s, generation, result) {
                signed_in(s, account, fx);
            }
        }
        Msg::ChangeServer => {
            begin_login(s);
            s.login.busy = false;
            s.login.server = None;
        }
        Msg::SignOut { delete_downloads } => {
            s.nav.overlays.clear();
            if delete_downloads {
                fx.extend(
                    s.downloads
                        .jobs
                        .iter()
                        .map(|j| Effect::Download(DownloadCmd::Delete(j.id.clone()))),
                );
            }
            if let Some(account) = s.account.take() {
                fx.push(Effect::SignOut {
                    account,
                    forget: true,
                });
                forget_user(s);
                s.playing = None;
                s.stopping.clear();
                s.interrupted.clear();
                s.login = Login::default();
            }
        }
        Msg::Outbox(rows) => {
            add_pending(s, rows);
            sync(s, false, fx);
        }

        // ---- navigation
        Msg::SelectTab(tab) => {
            s.nav.select(tab);
            match tab {
                Tab::Requests => requests::refresh(s, fx),
                Tab::Downloads => fx.push(Effect::Download(DownloadCmd::Refresh)),
                _ => open_current(s, fx),
            }
        }
        Msg::Open(route) => {
            s.nav.push(route);
            open_current(s, fx);
        }
        Msg::Show(overlay) => {
            if let Overlay::AddMedia { service, .. } = overlay {
                requests::load_choices(s, service, fx);
            }
            if let Overlay::Seerr { kind, id } = overlay {
                seerr::load(s, kind, id, fx);
            }
            s.nav.overlays.push(overlay);
            qbit::load_open(s, fx);
        }
        Msg::CloseOverlay => {
            s.nav.overlays.pop();
        }
        Msg::Back => match s.nav.back() {
            Back::Leave => fx.push(Effect::MoveToBack),
            Back::Handled => {
                let missing = |k: &PageKey| s.pages.get(k).is_none_or(|p| p.value.is_none());
                let keys = s.current_page().into_iter().chain(s.season_page());
                for key in keys.filter(missing).collect::<Vec<_>>() {
                    open_page(s, key, fx);
                }
            }
        },

        // ---- pages
        Msg::Refresh => refresh(s, fx),
        Msg::LoadMore => load_more(s, fx),
        Msg::SetSort { library, sort } => {
            s.sorts.insert(library, sort);
            open_current(s, fx);
        }
        Msg::SelectSeason {
            series_id,
            season_id,
        } => {
            s.seasons.insert(series_id, season_id);
            if let Some(key) = s.season_page() {
                open_page(s, key, fx);
            }
        }
        Msg::PageCached { key, page } => {
            let Some((mut page, at)) = page else { return };
            s.overlay_pending(|f| page.for_each(f));
            // The server may have been faster than the disk.
            if let Some(load) = s.pages.get_mut(&key).filter(|p| p.value.is_none()) {
                load.value = Some(page);
                load.fetched_at = Some(at);
                pick_season(s, &key, fx);
            }
        }
        Msg::PageLoaded {
            generation,
            key,
            mut result,
            at,
        } => {
            if let Ok(page) = &mut result {
                s.overlay_pending(|f| page.for_each(f));
            }
            let error = result.as_ref().err().cloned();
            if s.pages
                .get_mut(&key)
                .is_some_and(|p| p.finish(generation, result, at))
            {
                heard(s, error.as_ref(), fx);
                pick_season(s, &key, fx);
            }
        }
        Msg::MoreLoaded {
            generation,
            key,
            mut result,
        } => {
            if let Ok(more) = &mut result {
                s.overlay_pending(|f| more.items.iter_mut().for_each(f));
            }
            let Some(load) = s.pages.get_mut(&key).filter(|p| p.awaits(generation)) else {
                return;
            };
            load.refreshing = false;
            let error = result.as_ref().err().cloned();
            load.error = error.clone();
            if let (Ok(more), Some(PageData::Library(l))) = (result, &mut load.value) {
                l.total = more.total;
                // The list may have shifted on the server since the previous part.
                let new: Vec<Item> = more
                    .items
                    .into_iter()
                    .filter(|i| l.items.iter().all(|o| o.id != i.id))
                    .collect();
                l.items.extend(new);
            }
            heard(s, error.as_ref(), fx);
        }
        Msg::SearchInput(term) => {
            s.search.term = term;
            let generation = s.next();
            s.search.generation = generation;
            if s.search.term.trim().is_empty() {
                s.search.results = Load::default();
            } else {
                fx.push(Effect::StartTimer {
                    timer: Timer::Search,
                    generation,
                    after_ms: SEARCH_DELAY_MS,
                });
            }
        }
        Msg::SearchDone {
            generation,
            mut result,
            at,
        } => {
            if let Ok(items) = &mut result {
                s.overlay_pending(|f| items.iter_mut().for_each(f));
            }
            let error = result.as_ref().err().cloned();
            if s.search.results.finish(generation, result, at) {
                heard(s, error.as_ref(), fx);
            }
        }

        // ---- watched state
        Msg::SetWatched {
            item_id,
            watched,
            at,
        } => set_watched(s, item_id, watched, at, fx),
        Msg::PlayedSet { item_id: _, result } => {
            if let Err(e) = &result {
                s.notify(
                    Level::Error,
                    format!("Couldn't change the watched state. {}", e.message),
                );
            }
            heard(s, result.as_ref().err(), fx);
            // Also after a failure: that takes back what the screen already showed.
            refresh_watch_pages(s, fx);
        }
        Msg::ProgressSaved(Ok(())) => sync(s, false, fx),
        Msg::ProgressSaved(Err(e)) => s.notify(
            Level::Error,
            format!("Your progress was not saved. {}", e.message),
        ),
        Msg::Synced {
            generation,
            settled,
            result,
        } => {
            if s.syncing != Some(generation) {
                return;
            }
            s.syncing = None;
            let any = !settled.is_empty();
            for (id, at) in settled {
                if s.pending.get(&id).is_some_and(|p| p.occurred_at == at) {
                    s.pending.remove(&id);
                }
            }
            if any {
                refresh_watch_pages(s, fx);
            }
            let again = std::mem::take(&mut s.sync_again);
            match result {
                Ok(()) if again => sync(s, true, fx),
                Ok(()) => s.connection = Connection::Online,
                Err(e) => heard(s, Some(&e), fx),
            }
        }

        // ---- the rest
        Msg::SetSettings(settings) => {
            fx.push(Effect::SetDownloadLimits {
                connections: settings.download_connections,
                parallel: settings.parallel_downloads,
            });
            fx.push(Effect::SaveSettings(settings.clone()));
            s.settings = settings;
        }
        Msg::DismissNotice(id) => s.notices.retain(|n| n.id != id),
        Msg::Failed(e) => s.notify(Level::Error, e.message),
        Msg::Timer {
            timer: Timer::Search,
            generation,
        } => {
            if s.search.generation == generation {
                search(s, fx);
            }
        }

        Msg::Play { .. }
        | Msg::AllowVideoConversion
        | Msg::Player { .. }
        | Msg::PlayerRestored { .. }
        | Msg::Prepared { .. }
        | Msg::StopReported { .. }
        | Msg::PlayerLaunched { .. }
        | Msg::Timer {
            timer: Timer::DiscardInterrupted,
            ..
        } => playback::step(s, msg, fx),

        Msg::AddDownload { .. }
        | Msg::Download(_)
        | Msg::DownloadAdded { .. }
        | Msg::DownloadEvent(_)
        | Msg::Jobs { .. }
        | Msg::DownloadFailed(_)
        | Msg::DownloadServiceStarted
        | Msg::DownloadServiceStopped(_) => {
            let before = s.downloads.items.len();
            downloads::step(s, msg, fx);
            if s.downloads.items.len() != before {
                keep_artwork(s, fx);
            }
        }

        Msg::OpenSection(_)
        | Msg::LookupInput(_)
        | Msg::SaveArr { .. }
        | Msg::ForgetArr(_)
        | Msg::LoadChoices(_)
        | Msg::LoadManaged { .. }
        | Msg::LoadEpisodes { .. }
        | Msg::FindReleases { .. }
        | Msg::Arr(..)
        | Msg::FindInJellyfin { .. }
        | Msg::ArrSaved { .. }
        | Msg::ArrLoaded { .. }
        | Msg::ArrDone { .. }
        | Msg::FoundInJellyfin(_)
        | Msg::Timer {
            timer: Timer::Lookup | Timer::QueuePoll,
            ..
        } => requests::step(s, msg, fx),

        Msg::SaveQbit { .. }
        | Msg::ForgetQbit
        | Msg::Torrent(_)
        | Msg::QbitSaved { .. }
        | Msg::TorrentsSynced { .. }
        | Msg::TorrentLoaded { .. }
        | Msg::TorrentDone { .. }
        | Msg::Timer {
            timer: Timer::TorrentPoll,
            ..
        } => qbit::step(s, msg, fx),

        Msg::SaveSeerr { .. }
        | Msg::ForgetSeerr
        | Msg::LoadSeerr { .. }
        | Msg::RequestSeerr { .. }
        | Msg::SeerrSaved { .. }
        | Msg::SeerrRow { .. }
        | Msg::SeerrLoaded { .. }
        | Msg::SeerrExtra { .. }
        | Msg::SeerrRequested { .. } => seerr::step(s, msg, fx),

        Msg::AppUpdate(_)
        | Msg::AppInstall(_)
        | Msg::AppUpdateChecked { .. }
        | Msg::AppUpdateProgress { .. }
        | Msg::AppUpdateDownloaded { .. } => app_update::step(s, msg, fx),
    }
}

// ---- startup and account --------------------------------------------------------------------------

fn local(s: &mut State, d: LocalData, fx: &mut Fx) {
    s.ready = true;
    s.account = d.account;
    s.login.expired = d.expired;
    s.settings = d.settings;
    s.nav = d.nav;
    s.requests.radarr.config = d.radarr;
    s.requests.sonarr.config = d.sonarr;
    s.qbit.config = d.qbit;
    s.seerr.config = d.seerr;
    qbit::choose_section(s);
    app_update::load(s, d.installed, d.app_update, fx);
    add_pending(s, d.outbox);
    fx.push(Effect::SetDownloadLimits {
        connections: s.settings.download_connections,
        parallel: s.settings.parallel_downloads,
    });
    downloads::set_jobs(s, d.jobs, d.issues, false, fx);
    if d.database_reset {
        s.notify(Level::Error, "Saved data on this phone was damaged and had to be reset. Your downloads are still here.");
    }
    playback::recover(s, d.playbacks, fx);
    if !s.downloads.items.is_empty() {
        keep_artwork(s, fx);
    }
    refresh(s, fx);
    sync(s, true, fx);
}

fn begin_login(s: &mut State) -> u64 {
    let generation = s.next();
    s.login.generation = generation;
    s.login.busy = true;
    s.login.error = None;
    generation
}

fn end_login<T>(s: &mut State, generation: u64, result: Result<T, AppError>) -> Option<T> {
    if s.login.generation != generation || !s.login.busy {
        return None;
    }
    s.login.busy = false;
    match result {
        Ok(v) => Some(v),
        Err(mut e) => {
            if e.kind == ErrorKind::SignedOut {
                e.message = "Wrong user name or password.".into(); // a 401 here is not an expired session
            }
            s.login.error = Some(e);
            None
        }
    }
}

fn signed_in(s: &mut State, account: Account, fx: &mut Fx) {
    let same = s
        .login
        .expired
        .as_ref()
        .is_some_and(|o| o.server_id == account.server_id && o.user_id == account.user_id);
    if !same {
        forget_user(s);
    }
    s.login = Login::default();
    s.account = Some(account);
    s.connection = Connection::Online;
    fx.push(Effect::LoadOutbox);
    if !s.downloads.items.is_empty() {
        keep_artwork(s, fx);
    }
    refresh(s, fx);
}

fn keep_artwork(s: &State, fx: &mut Fx) {
    fx.push(Effect::SyncArtwork(s.downloads.artwork()));
}

/// Drop everything on screen that belongs to one user.
fn forget_user(s: &mut State) {
    s.pages.clear();
    s.seasons.clear();
    s.pending.clear();
    s.syncing = None;
    s.search = Search::default();
    s.requests.managed.clear();
    s.preparing = None;
    s.nav = Nav::default();
    s.connection = Connection::Unknown;
}

/// The server no longer accepts the token. Unlike a sign-out this keeps cached pages and unsynced
/// progress; downloads go on playing.
fn expire(s: &mut State, fx: &mut Fx) {
    if let Some(account) = s.account.take() {
        s.syncing = None;
        s.preparing = None;
        s.pages.values_mut().for_each(|p| p.refreshing = false);
        s.search.results.refreshing = false;
        s.login = Login {
            expired: Some(account.clone()),
            ..Default::default()
        };
        fx.push(Effect::SignOut {
            account,
            forget: false,
        });
    }
}

/// Learn from any answer (or missing answer) of the Jellyfin server.
fn heard(s: &mut State, error: Option<&AppError>, fx: &mut Fx) {
    match error.map(|e| e.kind) {
        Some(ErrorKind::SignedOut) => expire(s, fx),
        Some(ErrorKind::Offline) => s.connection = Connection::Offline,
        Some(
            ErrorKind::CertificateUntrusted
            | ErrorKind::Platform
            | ErrorKind::Bug
            | ErrorKind::StorageFull,
        ) => {}
        _ => {
            if s.connection != Connection::Online {
                s.connection = Connection::Online;
                sync(s, true, fx);
                if !s.downloads.items.is_empty() {
                    keep_artwork(s, fx); // some may be missing because the server was away
                }
            }
        }
    }
}

// ---- pages ----------------------------------------------------------------------------------------

/// Load whatever is on screen again.
fn refresh(s: &mut State, fx: &mut Fx) {
    match (s.nav.tab, s.current_page()) {
        (_, Some(_)) => open_current(s, fx),
        (Tab::Search, _) => search(s, fx),
        (Tab::Requests, _) => requests::refresh(s, fx),
        (Tab::Downloads, _) => fx.push(Effect::Download(DownloadCmd::Refresh)),
        _ => {}
    }
}

fn open_current(s: &mut State, fx: &mut Fx) {
    for key in s.current_page().into_iter().chain(s.season_page()) {
        open_page(s, key, fx);
    }
}

/// Which episodes a series page starts with: the season being watched, else the first that is not
/// Specials. An earlier choice stays unless that season is gone.
fn pick_season(s: &mut State, key: &PageKey, fx: &mut Fx) {
    let PageKey::Item { id } = key else { return };
    let Some(PageData::Item(d)) = s.pages.get(key).and_then(|p| p.value.as_ref()) else {
        return;
    };
    let exists = |id: &String| d.seasons.iter().any(|x| x.id == *id);
    if d.seasons.is_empty() || s.seasons.get(id).is_some_and(exists) {
        return;
    }
    let watching = d.next_up.as_ref().and_then(|n| n.season_id.clone());
    let regular = || d.seasons.iter().find(|x| x.index_number != Some(0));
    let season_id = watching
        .filter(exists)
        .or_else(|| regular().or(d.seasons.first()).map(|x| x.id.clone()));
    s.seasons
        .insert(id.clone(), season_id.unwrap_or_default());
    if s.current_page().as_ref() == Some(key) {
        if let Some(key) = s.season_page() {
            open_page(s, key, fx);
        }
    }
}

/// Show what is cached, then ask the server.
fn open_page(s: &mut State, key: PageKey, fx: &mut Fx) {
    if s.account.is_none() {
        return;
    }
    if key == PageKey::Home {
        seerr::rows(s, fx);
    }
    if s.pages.len() >= PAGES_IN_MEMORY && !s.pages.contains_key(&key) {
        let (nav, seasons) = (&s.nav, &s.seasons);
        s.pages.retain(|k, _| match k {
            PageKey::Home => true,
            PageKey::Season {
                series_id,
                season_id,
            } if seasons.get(series_id) == Some(season_id) => true,
            _ => nav.routes().any(|r| r.needs(k)),
        });
    }
    let load = s.pages.entry(key.clone()).or_default();
    if load.value.is_none() && !load.refreshing {
        fx.push(Effect::ReadPage(key.clone()));
    }
    if !load.refreshing {
        reload(s, key, fx);
    }
}

fn reload(s: &mut State, key: PageKey, fx: &mut Fx) {
    let generation = s.next();
    let load = s.pages.entry(key.clone()).or_default();
    load.begin(generation);
    // Fetch as much as is loaded, or the list would shrink under the user's finger.
    let limit = match &load.value {
        Some(PageData::Library(l)) => l.items.len().max(PAGE_SIZE),
        _ => PAGE_SIZE,
    };
    fx.push(Effect::FetchPage {
        generation,
        key,
        limit,
    });
}

fn load_more(s: &mut State, fx: &mut Fx) {
    let generation = s.next();
    let Some(key) = s.current_page() else { return };
    let Some(load) = s.pages.get_mut(&key).filter(|p| !p.refreshing) else {
        return;
    };
    if let Some(PageData::Library(l)) = &load.value {
        if l.items.len() < l.total {
            let start = l.items.len();
            load.begin(generation);
            fx.push(Effect::FetchMore {
                generation,
                key,
                start,
            });
        }
    }
}

fn search(s: &mut State, fx: &mut Fx) {
    let term = s.search.term.trim().to_owned();
    if !term.is_empty() && s.account.is_some() {
        let generation = s.next();
        s.search.results.begin(generation);
        fx.push(Effect::Search { generation, term });
    }
}

/// Continue Watching and the current page. Replaces a running request: it may have read the state
/// from before the change.
fn refresh_watch_pages(s: &mut State, fx: &mut Fx) {
    if s.account.is_none() {
        return;
    }
    let current = s.current_page().filter(|k| *k != PageKey::Home);
    for key in current
        .into_iter()
        .chain(s.season_page())
        .chain([PageKey::Home])
    {
        if s.pages.contains_key(&key) {
            reload(s, key, fx);
        }
    }
}

// ---- watched state --------------------------------------------------------------------------------

fn each_item(s: &mut State, f: &mut dyn FnMut(&mut Item)) {
    s.pages
        .values_mut()
        .filter_map(|p| p.value.as_mut())
        .for_each(|p| p.for_each(f));
    s.search
        .results
        .value
        .iter_mut()
        .flatten()
        .for_each(&mut *f);
    s.downloads.items.values_mut().for_each(|o| f(&mut o.item));
}

fn set_watched(s: &mut State, item_id: String, watched: bool, at: i64, fx: &mut Fx) {
    // An unknown item may be a series, for which only the server's own call is right.
    let single = s.item(&item_id).is_some_and(|i| !is_container(i));
    if single {
        let Some(who) = s.identity() else { return };
        let p = Progress {
            server_id: who.server_id.clone(),
            user_id: who.user_id.clone(),
            item_id,
            position_ticks: 0,
            played: Some(watched),
            occurred_at: at,
        };
        if remember(s, &p) {
            fx.push(Effect::SaveProgress(p));
        }
    } else if s.account.is_none() || s.connection == Connection::Offline {
        s.notify(
            Level::Error,
            "Marking a whole series, season or collection needs the server.",
        );
    } else {
        each_item(s, &mut |i| {
            if i.id == item_id {
                i.user_data.played = watched;
                i.user_data.unplayed_item_count =
                    i.user_data.unplayed_item_count.filter(|_| !watched);
            } else if i.series_id.as_ref() == Some(&item_id)
                || i.season_id.as_ref() == Some(&item_id)
            {
                set_progress(i, 0, Some(watched));
            }
        });
        fx.push(Effect::SetPlayed {
            item_id,
            played: watched,
        });
    }
}

fn add_pending(s: &mut State, rows: Vec<Progress>) {
    for p in rows {
        remember(s, &p);
    }
}

/// Show progress everywhere at once and hold it until the server has it. Same rule as
/// `Store::put_progress`: the newest wins, an undecided `played` keeps the earlier decision.
fn remember(s: &mut State, p: &Progress) -> bool {
    let old = s.pending.get(&p.item_id);
    if old.is_some_and(|o| o.occurred_at > p.occurred_at) {
        return false;
    }
    let merged = Progress {
        played: p.played.or(old.and_then(|o| o.played)),
        ..p.clone()
    };
    each_item(s, &mut |i| {
        if i.id == merged.item_id {
            set_progress(i, merged.position_ticks, merged.played);
        }
    });
    s.pending.insert(p.item_id.clone(), merged);
    true
}

/// `force`: there is reason to believe the server is back.
fn sync(s: &mut State, force: bool, fx: &mut Fx) {
    if s.account.is_none()
        || s.pending.is_empty()
        || (!force && s.connection == Connection::Offline)
    {
        return;
    }
    if s.syncing.is_some() {
        s.sync_again = true;
        return;
    }
    let generation = s.next();
    s.syncing = Some(generation);
    fx.push(Effect::SyncOutbox { generation });
}
