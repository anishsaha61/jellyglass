//! Torrents on the server. qBittorrent is asked every other second, but only while they are on
//! screen: [`follow`] looks after every message whether that has changed.

use super::*;
use jellyglass_qbit::Action;

const POLL_MS: u64 = 2000;
/// qBittorrent takes a moment until its lists show what an action did.
const AFTER_ACTION_MS: u64 = 600;
/// While it can't be reached.
const RETRY_MS: u64 = 5000;
/// Files and trackers change slowly: ask with every third list.
const DETAILS_EVERY: u32 = 3;

pub(super) fn step(s: &mut State, msg: Msg, fx: &mut Fx) {
    match msg {
        Msg::SaveQbit {
            url,
            username,
            password,
        } => {
            let generation = s.next();
            s.qbit.test.begin(generation);
            fx.push(Effect::SaveQbit {
                generation,
                url,
                username,
                password,
            });
        }
        Msg::QbitSaved {
            generation,
            result,
            at,
        } => {
            let (server, info) = match result {
                Ok((server, info)) => (Ok(server), Some(info)),
                Err(e) => (Err(e), None),
            };
            if s.qbit.test.finish(generation, server, at) && info.is_some() {
                // The torrents of another server mean nothing any more.
                s.qbit = Qbit {
                    config: info,
                    test: std::mem::take(&mut s.qbit.test),
                    setup: s.next(),
                    ..Default::default()
                };
                choose_section(s);
            }
        }
        Msg::ForgetQbit => {
            s.qbit = Qbit {
                setup: s.next(),
                ..Default::default()
            };
            fx.push(Effect::ForgetQbit);
        }

        Msg::Timer { generation, .. } => {
            if s.qbit.live && s.qbit.poll_generation == generation {
                sync(s, fx);
            }
        }
        Msg::TorrentsSynced {
            generation,
            result,
            at,
        } => {
            if s.qbit.sync.awaits(generation) {
                synced(s, generation, result, at, fx);
            }
        }
        Msg::TorrentLoaded {
            generation,
            hash,
            result,
            at,
        } => {
            if let Some((_, load)) = s.qbit.details.as_mut().filter(|(h, _)| *h == hash) {
                load.finish(generation, result, at);
            }
        }

        Msg::Torrent(action) => act(s, action, fx),
        Msg::TorrentDone {
            generation,
            action,
            result,
        } if generation == s.qbit.setup => done(s, action, result, fx),
        _ => {}
    }
}

/// Without Radarr and Sonarr, torrents are what the tab is for.
pub(super) fn choose_section(s: &mut State) {
    let r = &mut s.requests;
    if s.qbit.config.is_some() && r.radarr.config.is_none() && r.sonarr.config.is_none() {
        r.section = Section::Torrents;
    }
}

/// Start when the torrents come on screen, stop when they leave it.
pub(super) fn follow(s: &mut State, fx: &mut Fx) {
    let on_screen = s.ready
        && s.visible
        && s.account.is_some()
        && s.qbit.config.is_some()
        && s.nav.tab == Tab::Requests
        && s.nav.top().is_none()
        && s.requests.section == Section::Torrents;
    if on_screen == s.qbit.live {
        return;
    }
    s.qbit.live = on_screen;
    s.qbit.poll_generation = s.next(); // a waiting timer means nothing any more
    if on_screen {
        sync(s, fx);
    }
}

/// Ask now. The next question is planned when the answer is there.
pub(super) fn sync(s: &mut State, fx: &mut Fx) {
    // A slow server must not collect a line of requests.
    if s.qbit.config.is_none() || s.qbit.sync.refreshing {
        return;
    }
    let generation = s.next();
    s.qbit.poll_generation = generation;
    s.qbit.sync.begin(generation);
    fx.push(Effect::SyncTorrents {
        generation,
        rid: s.qbit.main.rid,
    });
}

fn plan(s: &mut State, after_ms: u64, fx: &mut Fx) {
    if !s.qbit.live {
        return;
    }
    let generation = s.next();
    s.qbit.poll_generation = generation;
    fx.push(Effect::StartTimer {
        timer: Timer::TorrentPoll,
        generation,
        after_ms,
    });
}

fn synced(
    s: &mut State,
    generation: u64,
    result: Result<Box<jellyglass_qbit::Delta>, AppError>,
    at: i64,
    fx: &mut Fx,
) {
    let result = result.map(|delta| s.qbit.main.apply(*delta));
    s.qbit.sync.finish(generation, result, at);
    for key in std::mem::take(&mut s.qbit.settling) {
        s.qbit.busy.remove(&key);
    }
    match &s.qbit.sync.error {
        Some(e) if is_offline(e) => return plan(s, RETRY_MS, fx),
        // A wrong password, a ban, a wrong address: asking again changes nothing, and could make it
        // worse. The user has a button for it.
        Some(_) => return,
        None => {}
    }
    let known = &s.qbit.main.torrents;
    s.nav.overlays.retain(|o| match o {
        Overlay::Torrent { hash } | Overlay::ConfirmDeleteTorrent { hash } => {
            known.contains_key(hash)
        }
        _ => true,
    });
    s.qbit.polls = s.qbit.polls.wrapping_add(1);
    if s.qbit.polls.is_multiple_of(DETAILS_EVERY) && s.qbit.live {
        load_open(s, fx);
    }
    plan(s, POLL_MS, fx);
}

/// Files and trackers of the torrent whose page is open.
pub(super) fn load_open(s: &mut State, fx: &mut Fx) {
    let open = s.nav.overlays.iter().rev().find_map(|o| match o {
        Overlay::Torrent { hash } => Some(hash.clone()),
        _ => None,
    });
    let Some(hash) = open else {
        s.qbit.details = None;
        return;
    };
    let generation = s.next();
    if s.qbit.details.as_ref().is_none_or(|(h, _)| *h != hash) {
        s.qbit.details = Some((hash.clone(), Load::default()));
    }
    if let Some((_, load)) = s.qbit.details.as_mut().filter(|(_, l)| !l.refreshing) {
        load.begin(generation);
        fx.push(Effect::LoadTorrent { generation, hash });
    }
}

fn act(s: &mut State, action: Action, fx: &mut Fx) {
    // Never kept for later: a "delete" that fires hours afterwards would surprise the user.
    if let Some(why) = s.qbit.blocked() {
        return s.notify(Level::Error, why);
    }
    if !s.qbit.busy.insert(action.key()) {
        return;
    }
    if let (Action::Delete { .. }, Some(Overlay::ConfirmDeleteTorrent { .. })) =
        (&action, s.nav.overlays.last())
    {
        s.nav.overlays.pop();
    }
    fx.push(Effect::TorrentAct {
        generation: s.qbit.setup,
        action,
    });
}

fn done(s: &mut State, action: Action, result: Result<(), AppError>, fx: &mut Fx) {
    let key = action.key();
    if let Err(e) = result {
        s.qbit.busy.remove(&key);
        return s.notify(Level::Error, e.message);
    }
    match action {
        Action::Add { .. } => {
            if let Some(Overlay::AddTorrent) = s.nav.overlays.last() {
                s.nav.overlays.pop();
            }
            s.notify(Level::Info, "Sent to qBittorrent.");
        }
        Action::Delete { .. } => s.notify(Level::Info, "Removed from qBittorrent."),
        Action::Recheck(_) => s.notify(Level::Info, "qBittorrent checks the files again."),
        Action::Reannounce(_) => s.notify(Level::Info, "The trackers are asked again."),
        _ => {}
    }
    if s.qbit.live && s.qbit.sync.error.is_none() {
        s.qbit.settling.insert(key);
        plan(s, AFTER_ACTION_MS, fx);
    } else {
        s.qbit.busy.remove(&key);
    }
}
