use super::*;
use crate::{nav::Route, watch};
use jellyglass_core::{
    models::{Kind, TICKS_PER_MS},
    playback::{Conversion, PlayerState, Report},
};
use jellyglass_store::PlaybackSession;

/// Android recreates a killed player within moments of the process starting.
const RESTORE_WINDOW_MS: u64 = 30_000;

pub(super) fn step(s: &mut State, msg: Msg, fx: &mut Fx) {
    match msg {
        Msg::Play { item_id, from } => play(s, item_id, from, fx),
        Msg::AllowVideoConversion => {
            if let Some(Overlay::AskVideoConversion { .. }) = s.nav.overlays.last() {
                if let Some(Overlay::AskVideoConversion {
                    item_id,
                    start_ms,
                    tracks,
                }) = s.nav.overlays.pop()
                {
                    prepare(
                        s,
                        Want {
                            item_id,
                            start_ms,
                            conversion: Conversion::Video,
                            tracks,
                            local: None,
                            session_id: None,
                        },
                        fx,
                    );
                }
            }
        }
        Msg::Prepared { generation, result } => prepared(s, generation, result, fx),
        Msg::PlayerLaunched {
            session_id,
            result: Err(e),
        } => {
            if s.playing
                .as_ref()
                .is_some_and(|p| p.session.id == session_id)
            {
                s.playing = None;
                fx.push(Effect::FinishPlayback {
                    session_id,
                    progress: None,
                });
                s.notify(Level::Error, e.message);
            }
        }
        Msg::Player {
            session_id,
            event,
            state,
            at,
        } => player(s, &session_id, event, state, at, fx),
        Msg::StopReported { session_id, result } => stop_reported(s, session_id, result, fx),
        Msg::PlayerRestored { session_id } => restore(s, session_id, fx),
        Msg::Timer { .. } => {
            for p in std::mem::take(&mut s.interrupted) {
                fx.push(Effect::FinishPlayback {
                    session_id: p.id,
                    progress: None,
                });
            }
        }
        _ => {}
    }
}

fn play(s: &mut State, item_id: String, from: PlayFrom, fx: &mut Fx) {
    // "Play" on a series means its next episode.
    let next = match s
        .pages
        .get(&PageKey::Item {
            id: item_id.clone(),
        })
        .and_then(|p| p.value.as_ref())
    {
        Some(PageData::Item(d)) if is_container(&d.item) => match &d.next_up {
            Some(e) => Some(e.id.clone()),
            None => return s.notify(Level::Info, "Choose what to play."),
        },
        _ => None,
    };
    let item_id = next.unwrap_or(item_id);
    let local = s.local_copy(&item_id).map(str::to_owned);
    if local.is_none() && s.account.is_none() {
        return s.notify(Level::Error, "Sign in to play this.");
    }
    let in_window = leave_window(s, fx);
    let start_ms = match from {
        PlayFrom::Start => Some(0),
        PlayFrom::At(ms) => Some(ms),
        // The server only knows best if it knows everything.
        PlayFrom::Resume => match s.pending.get(&item_id) {
            _ if in_window.as_ref().is_some_and(|p| p.item_id == item_id) => {
                in_window.map(|p| p.position_ms)
            }
            Some(p) => Some(p.position_ticks / TICKS_PER_MS),
            None if local.is_some() => Some(
                s.item(&item_id)
                    .map_or(0, |i| i.user_data.playback_position_ticks / TICKS_PER_MS),
            ),
            None => None,
        },
    };
    prepare(
        s,
        Want {
            item_id,
            start_ms,
            conversion: Conversion::AsNeeded,
            tracks: Tracks::default(),
            local,
            session_id: None,
        },
        fx,
    );
}

/// The app is only reachable during playback when the player is a small window (picture in picture).
/// It makes room for what comes next, and its position is kept as after any other stop.
fn leave_window(s: &mut State, fx: &mut Fx) -> Option<PlaybackSession> {
    let p = s.playing.as_ref()?.session.clone();
    let state = PlayerState {
        position_ms: p.position_ms,
        paused: true,
        audio_index: p.audio_index,
        subtitle_index: p.subtitle_index,
    };
    player(s, &p.id, PlayerEvent::Stopped, state, p.updated_at, fx);
    fx.push(Effect::ClosePlayer {
        session_id: p.id.clone(),
    });
    Some(p)
}

struct Want {
    item_id: String,
    start_ms: Option<i64>,
    conversion: Conversion,
    tracks: Tracks,
    local: Option<String>,
    session_id: Option<String>,
}

fn prepare(s: &mut State, w: Want, fx: &mut Fx) {
    let Want {
        item_id,
        start_ms,
        conversion,
        tracks,
        local,
        session_id,
    } = w;
    let generation = s.next();
    s.preparing = Some(Preparing {
        item_id: item_id.clone(),
        start_ms,
        conversion,
        tracks,
        restoring: session_id.clone(),
        local: local.is_some(),
        generation,
    });
    let series = local.is_none() && s.item(&item_id).is_some_and(|i| i.kind() == Kind::Series);
    fx.push(Effect::Prepare {
        generation,
        item_id,
        series,
        start_ms,
        conversion,
        tracks,
        local,
        session_id,
    });
}

fn prepared(s: &mut State, generation: u64, result: Result<Prepared, AppError>, fx: &mut Fx) {
    let Some(p) = s.preparing.take_if(|p| p.generation == generation) else {
        return;
    };
    match result {
        Ok(Prepared::Ready {
            session,
            duration_ms,
        }) => {
            s.playing = Some(Playing {
                session: session.clone(),
                duration_ms,
                conversion: p.conversion,
            });
            fx.push(Effect::StartPlayer {
                session,
                already_open: p.restoring.is_some(),
            });
        }
        Ok(Prepared::NeedsVideoConversion) => {
            give_up_restoring(s, &p, fx);
            s.nav.overlays.push(Overlay::AskVideoConversion {
                item_id: p.item_id,
                start_ms: p.start_ms,
                tracks: p.tracks,
            });
        }
        // The file is gone or unreadable, but the server may still have the film.
        Err(e) if p.local && s.account.is_some() => {
            log::warn!("local playback failed, asking the server: {}", e.detail);
            let Preparing {
                item_id,
                start_ms,
                conversion,
                tracks,
                restoring,
                ..
            } = p;
            prepare(
                s,
                Want {
                    item_id,
                    start_ms,
                    conversion,
                    tracks,
                    local: None,
                    session_id: restoring,
                },
                fx,
            );
        }
        Err(e) => {
            give_up_restoring(s, &p, fx);
            s.notify(Level::Error, e.message.clone());
            if !p.local {
                heard(s, Some(&e), fx);
            }
        }
    }
}

/// Close the waiting player and show the detail page instead.
fn give_up_restoring(s: &mut State, p: &Preparing, fx: &mut Fx) {
    if let Some(session_id) = p.restoring.clone() {
        fx.push(Effect::ClosePlayer {
            session_id: session_id.clone(),
        });
        fx.push(Effect::FinishPlayback {
            session_id,
            progress: None,
        });
        s.nav.push(Route::Item {
            id: p.item_id.clone(),
        });
        open_current(s, fx);
    }
}

fn player(
    s: &mut State,
    session_id: &str,
    event: PlayerEvent,
    state: PlayerState,
    at: i64,
    fx: &mut Fx,
) {
    let Some(p) = s.playing.as_mut().filter(|p| p.session.id == session_id) else {
        return;
    };
    p.session.position_ms = state.position_ms.max(0);
    p.session.audio_index = state.audio_index;
    p.session.subtitle_index = state.subtitle_index;
    p.session.updated_at = at;
    // On disk first: the process may be gone before the report is.
    fx.push(Effect::SavePlayback(p.session.clone()));
    let report = match event {
        PlayerEvent::Started => Report::Start,
        PlayerEvent::Progress => Report::Progress,
        PlayerEvent::Stopped | PlayerEvent::SwitchTrack | PlayerEvent::Failed(_) => Report::Stop,
    };
    if !p.session.local {
        fx.push(Effect::Report {
            session_id: session_id.to_owned(),
            report,
            state,
        });
    }
    if report != Report::Stop {
        return;
    }
    let Some(p) = s.playing.take() else { return };
    if p.session.local {
        finish(s, &p, fx);
    } else {
        s.stopping.insert(session_id.to_owned(), p.clone());
    }
    if event != PlayerEvent::Stopped {
        fx.push(Effect::ClosePlayer {
            session_id: session_id.to_owned(),
        });
    }
    match event {
        PlayerEvent::Failed(why) => failed(s, p, why, fx),
        PlayerEvent::SwitchTrack => again(s, p.clone(), p.conversion, fx),
        _ => {}
    }
}

/// Open the same thing at the same place, from the server.
fn again(s: &mut State, p: Playing, conversion: Conversion, fx: &mut Fx) {
    let tracks = tracks_of(&p.session);
    let (item_id, start_ms) = (p.session.item_id, Some(p.session.position_ms));
    prepare(
        s,
        Want {
            item_id,
            start_ms,
            conversion,
            tracks,
            local: None,
            session_id: None,
        },
        fx,
    );
}

fn tracks_of(p: &PlaybackSession) -> Tracks {
    Tracks {
        audio: p.audio_index,
        subtitle: p.subtitle_index,
    }
}

/// Original -> audio converted -> ask -> video converted.
fn failed(s: &mut State, p: Playing, why: PlayerFailure, fx: &mut Fx) {
    match (why, p.conversion) {
        (PlayerFailure::Network, _) => {
            s.connection = Connection::Offline;
            s.notify(Level::Error, "The connection to the server was lost.");
        }
        (PlayerFailure::Decoder, Conversion::AsNeeded | Conversion::Audio)
            if s.account.is_none() =>
        {
            s.notify(
                Level::Error,
                "This phone can't decode this file. Sign in to let the server convert it.",
            )
        }
        (PlayerFailure::Decoder, Conversion::AsNeeded) => again(s, p, Conversion::Audio, fx),
        (PlayerFailure::Decoder, Conversion::Audio) => {
            let tracks = tracks_of(&p.session);
            s.nav.overlays.push(Overlay::AskVideoConversion {
                item_id: p.session.item_id,
                start_ms: Some(p.session.position_ms),
                tracks,
            })
        }
        _ => s.notify(Level::Error, "Playback failed."),
    }
}

fn progress_of(s: &State, session: &PlaybackSession, duration_ms: Option<i64>) -> Option<Progress> {
    let who = s.identity()?;
    let (position_ticks, played) = watch::judge(
        session.position_ms,
        duration_ms,
        &watch::Thresholds::default(),
    )?;
    Some(Progress {
        server_id: who.server_id.clone(),
        user_id: who.user_id.clone(),
        item_id: session.item_id.clone(),
        position_ticks,
        played,
        occurred_at: session.updated_at,
    })
}

/// Hand the end of a playback to the outbox.
fn finish(s: &mut State, p: &Playing, fx: &mut Fx) {
    let progress = progress_of(s, &p.session, p.duration_ms).filter(|x| remember(s, x));
    fx.push(Effect::FinishPlayback {
        session_id: p.session.id.clone(),
        progress,
    });
}

fn stop_reported(s: &mut State, session_id: String, result: Result<(), AppError>, fx: &mut Fx) {
    let Some(p) = s.stopping.remove(&session_id) else {
        return;
    };
    match &result {
        Ok(()) => {
            // The server has it, and it is newer than anything still queued for this item.
            fx.push(Effect::FinishPlayback {
                session_id,
                progress: None,
            });
            refresh_watch_pages(s, fx);
        }
        Err(_) => finish(s, &p, fx),
    }
    heard(s, result.as_ref().err(), fx);
}

/// Playbacks an earlier process left behind. Their progress is queued now; the sessions stay a
/// moment longer in case Android brings the player back.
pub(super) fn recover(s: &mut State, playbacks: Vec<PlaybackSession>, fx: &mut Fx) {
    if playbacks.is_empty() && s.restore_wanted.is_none() {
        return;
    }
    for p in &playbacks {
        let duration = s.item(&p.item_id).and_then(duration_ms);
        if let Some(progress) = progress_of(s, p, duration).filter(|x| remember(s, x)) {
            fx.push(Effect::SaveProgress(progress));
        }
    }
    s.interrupted = playbacks;
    let generation = s.next();
    fx.push(Effect::StartTimer {
        timer: Timer::DiscardInterrupted,
        generation,
        after_ms: RESTORE_WINDOW_MS,
    });
    if let Some(id) = s.restore_wanted.take() {
        restore(s, id, fx);
    }
}

fn restore(s: &mut State, session_id: String, fx: &mut Fx) {
    if !s.ready {
        s.restore_wanted = Some(session_id);
    } else if let Some(p) = s.playing.as_ref().filter(|p| p.session.id == session_id) {
        // Only the Activity was recreated.
        fx.push(Effect::StartPlayer {
            session: p.session.clone(),
            already_open: true,
        });
    } else if let Some(i) = s.interrupted.iter().position(|p| p.id == session_id) {
        let p = s.interrupted.remove(i);
        let local = s.local_copy(&p.item_id).map(str::to_owned);
        let tracks = tracks_of(&p);
        let PlaybackSession {
            id,
            item_id,
            position_ms,
            ..
        } = p;
        prepare(
            s,
            Want {
                item_id,
                start_ms: Some(position_ms),
                conversion: Conversion::AsNeeded,
                tracks,
                local,
                session_id: Some(id),
            },
            fx,
        );
    } else {
        fx.push(Effect::ClosePlayer { session_id });
    }
}
