use super::*;
use crate::nav::Route;
use jellyglass_arr::{ActionLock, Service, QUEUE_PAGE_POLL};

const LOOKUP_DELAY_MS: u64 = 400;
const BOTH: [Service; 2] = [Service::Radarr, Service::Sonarr];

/// Take the expected kind of answer out of `ArrData`.
macro_rules! pick {
    ($result:expr, $kind:ident) => {
        $result.and_then(|d| match d {
            ArrData::$kind(v) => Ok(v),
            _ => Err(AppError::new(
                ErrorKind::Bug,
                "Something went wrong in the app.",
                "mismatched arr answer",
            )),
        })
    };
}

pub(super) fn step(s: &mut State, msg: Msg, fx: &mut Fx) {
    match msg {
        Msg::OpenSection(section) => {
            s.requests.section = section;
            s.requests.sent = ActionLock::default();
            refresh(s, fx);
        }
        Msg::LookupInput(term) => {
            s.requests.term = term;
            let generation = s.next();
            s.requests.lookup_generation = generation;
            if s.requests.term.trim().chars().count() < 2 {
                for v in BOTH {
                    s.requests.server_mut(v).lookup = Load::default();
                }
            } else {
                fx.push(Effect::StartTimer {
                    timer: Timer::Lookup,
                    generation,
                    after_ms: LOOKUP_DELAY_MS,
                });
            }
        }
        Msg::Timer {
            timer: Timer::Lookup,
            generation,
        } => {
            if s.requests.lookup_generation == generation {
                lookup(s, fx);
            }
        }
        Msg::Timer { generation, .. } => {
            if s.requests.poll_generation == generation {
                poll(s, fx);
            }
        }

        Msg::SaveArr {
            service,
            url,
            api_key,
        } => {
            let generation = s.next();
            s.requests.server_mut(service).test.begin(generation);
            fx.push(Effect::SaveArr {
                generation,
                service,
                url,
                api_key,
            });
        }
        Msg::ArrSaved {
            generation,
            service,
            result,
            at,
        } => {
            let (test, info) = match result {
                Ok((test, info)) => (Ok(test), Some(info)),
                Err(e) => (Err(e), None),
            };
            let server = s.requests.server_mut(service);
            if server.test.finish(generation, test, at) && info.is_some() {
                // Lists of the previous address mean nothing any more.
                *server = ArrServer {
                    config: info,
                    test: std::mem::take(&mut server.test),
                    ..Default::default()
                };
                s.requests.managed.clear();
            }
        }
        Msg::ForgetArr(service) => {
            *s.requests.server_mut(service) = ArrServer::default();
            s.requests.managed.clear();
            fx.push(Effect::ForgetArr(service));
        }

        Msg::LoadChoices(service) => load_choices(s, service, fx),
        Msg::LoadManaged { item_id } => {
            use jellyglass_core::models::Kind;
            let service = match s.item(&item_id).map(Item::kind) {
                Some(Kind::Movie) => Service::Radarr,
                Some(Kind::Series) => Service::Sonarr,
                _ => return,
            };
            fetch(s, service, ArrQuery::Managed { item_id }, fx);
        }
        Msg::LoadEpisodes { series_id } => {
            fetch(s, Service::Sonarr, ArrQuery::Episodes { series_id }, fx)
        }
        Msg::FindReleases { target, title } => {
            if refuse_if_blocked(s, target.service()) {
                return;
            }
            if !matches!(s.nav.overlays.last(), Some(Overlay::Releases { target: t, .. }) if *t == target)
            {
                s.nav.overlays.push(Overlay::Releases { target, title });
            }
            // A new list is a new chance to grab.
            s.requests.sent = ActionLock::default();
            fetch(s, target.service(), ArrQuery::Releases(target), fx);
        }
        Msg::ArrLoaded {
            generation,
            service,
            query,
            result,
            at,
        } => loaded(s, generation, service, query, result, at),

        Msg::Arr(service, action) => act(s, service, action, fx),
        Msg::ArrDone {
            service,
            action,
            result,
        } => done(s, service, action, result, fx),

        Msg::FindInJellyfin {
            service,
            title,
            year,
        } => {
            if s.account.is_none() || s.connection == Connection::Offline {
                s.notify(Level::Error, "Can't reach Jellyfin.");
            } else {
                fx.push(Effect::FindInJellyfin {
                    service,
                    title,
                    year,
                });
            }
        }
        Msg::FoundInJellyfin(Ok(Some(id))) => {
            s.nav.push(Route::Item { id });
            open_current(s, fx);
        }
        Msg::FoundInJellyfin(Ok(None)) => s.notify(Level::Info, "Not in Jellyfin yet."),
        Msg::FoundInJellyfin(Err(e)) => {
            s.notify(Level::Error, e.message.clone());
            heard(s, Some(&e), fx);
        }
        _ => {}
    }
}

/// Reload the section on screen, and keep the queue moving while it is visible.
pub(super) fn refresh(s: &mut State, fx: &mut Fx) {
    let query = match s.requests.section {
        Section::Search => return lookup(s, fx),
        Section::Queue => return poll(s, fx),
        Section::Torrents => return super::qbit::sync(s, fx),
        Section::Missing => ArrQuery::Missing,
        Section::Calendar => ArrQuery::Calendar,
    };
    for v in BOTH {
        fetch(s, v, query.clone(), fx);
    }
}

fn lookup(s: &mut State, fx: &mut Fx) {
    let term = s.requests.term.trim().to_owned();
    if term.chars().count() >= 2 {
        for v in BOTH {
            fetch(s, v, ArrQuery::Lookup(term.clone()), fx);
        }
    }
}

fn poll(s: &mut State, fx: &mut Fx) {
    if !s.visible || s.nav.tab != Tab::Requests || s.requests.section != Section::Queue {
        return;
    }
    for v in BOTH {
        // A slow server must not collect a line of requests.
        if !s.requests.server(v).queue.refreshing {
            fetch(s, v, ArrQuery::Queue, fx);
        }
    }
    let generation = s.next();
    s.requests.poll_generation = generation;
    fx.push(Effect::StartTimer {
        timer: Timer::QueuePoll,
        generation,
        after_ms: QUEUE_PAGE_POLL.as_millis() as u64,
    });
}

pub(super) fn load_choices(s: &mut State, service: Service, fx: &mut Fx) {
    fetch(s, service, ArrQuery::Choices, fx);
}

fn fetch(s: &mut State, service: Service, query: ArrQuery, fx: &mut Fx) {
    if s.requests.server(service).config.is_none() {
        return;
    }
    let generation = s.next();
    let r = &mut s.requests;
    let server = r.server_mut(service);
    match &query {
        ArrQuery::Queue => server.queue.begin(generation),
        ArrQuery::Missing => server.missing.begin(generation),
        ArrQuery::Calendar => server.calendar.begin(generation),
        ArrQuery::Lookup(_) => server.lookup.begin(generation),
        ArrQuery::Choices => server.choices.begin(generation),
        ArrQuery::Managed { item_id } => r
            .managed
            .entry(item_id.clone())
            .or_default()
            .begin(generation),
        ArrQuery::Episodes { series_id } => {
            r.episodes.entry(*series_id).or_default().begin(generation)
        }
        ArrQuery::Releases(target) => {
            // Never show one film's releases under another's name.
            if r.releases.as_ref().is_none_or(|(t, _)| t != target) {
                r.releases = Some((*target, Load::default()));
            }
            if let Some((_, load)) = &mut r.releases {
                load.begin(generation);
            }
        }
    }
    fx.push(Effect::ArrFetch {
        generation,
        service,
        query,
    });
}

fn loaded(
    s: &mut State,
    generation: u64,
    service: Service,
    query: ArrQuery,
    result: Result<ArrData, AppError>,
    at: i64,
) {
    let unreachable = result.as_ref().is_err_and(is_offline);
    let r = &mut s.requests;
    let server = r.server_mut(service);
    let current = match &query {
        ArrQuery::Queue => server.queue.finish(generation, pick!(result, Queue), at),
        ArrQuery::Missing => server
            .missing
            .finish(generation, pick!(result, Missing), at),
        ArrQuery::Calendar => server
            .calendar
            .finish(generation, pick!(result, Calendar), at),
        ArrQuery::Lookup(_) => server.lookup.finish(generation, pick!(result, Lookup), at),
        ArrQuery::Choices => server
            .choices
            .finish(generation, pick!(result, Choices), at),
        ArrQuery::Managed { item_id } => r
            .managed
            .get_mut(item_id)
            .is_some_and(|l| l.finish(generation, pick!(result, Managed), at)),
        ArrQuery::Episodes { series_id } => r
            .episodes
            .get_mut(series_id)
            .is_some_and(|l| l.finish(generation, pick!(result, Episodes), at)),
        // A release search waits for every indexer: its timeout does not mean the server is away.
        ArrQuery::Releases(target) => {
            if let Some((_, load)) = r.releases.as_mut().filter(|(t, _)| t == target) {
                load.finish(generation, pick!(result, Releases), at);
            }
            return;
        }
    };
    if current {
        r.server_mut(service).unreachable = unreachable;
    }
}

/// Requests are never queued for later: one that fires hours afterwards would surprise the user.
fn refuse_if_blocked(s: &mut State, service: Service) -> bool {
    match s.requests.blocked(service) {
        Some(why) => {
            s.notify(Level::Error, why);
            true
        }
        None => false,
    }
}

fn act(s: &mut State, service: Service, action: ArrAction, fx: &mut Fx) {
    if refuse_if_blocked(s, service) {
        return;
    }
    let key = action.key(service);
    if !(if action.once() {
        s.requests.sent.begin(&key)
    } else {
        s.requests.busy.insert(key)
    }) {
        return;
    }
    let answered = matches!(
        (&action, s.nav.overlays.last()),
        (ArrAction::Grab(_), Some(Overlay::ConfirmGrab { .. }))
            | (
                ArrAction::RemoveFromQueue { .. },
                Some(Overlay::ConfirmRemoveFromQueue { .. })
            )
            | (
                ArrAction::Delete { .. },
                Some(Overlay::ConfirmDeleteMedia { .. })
            )
    );
    if answered {
        s.nav.overlays.pop();
    }
    match &action {
        ArrAction::AddMovie(_, o) => s.settings.add_movie = Some(o.clone()),
        ArrAction::AddSeries(_, o) => s.settings.add_series = Some(o.clone()),
        _ => {}
    }
    if matches!(action, ArrAction::AddMovie(..) | ArrAction::AddSeries(..)) {
        fx.push(Effect::SaveSettings(s.settings.clone()));
    }
    fx.push(Effect::ArrAct { service, action });
}

fn done(
    s: &mut State,
    service: Service,
    action: ArrAction,
    result: Result<(), AppError>,
    fx: &mut Fx,
) {
    let key = action.key(service);
    s.requests.busy.remove(&key);
    if let Err(e) = result {
        if action.once() {
            s.requests.sent.failed(&key, e.message.clone());
        }
        return s.notify(Level::Error, e.message);
    }
    if action.once() {
        s.requests.sent.succeeded(&key);
    }
    match action {
        ArrAction::AddMovie(..) | ArrAction::AddSeries(..) => {
            if let Some(Overlay::AddMedia { .. }) = s.nav.overlays.last() {
                s.nav.overlays.pop();
            }
            s.notify(Level::Info, format!("Added to {}.", service.label()));
            lookup(s, fx); // now shows it as added
        }
        ArrAction::Command(_) => {
            s.notify(Level::Info, format!("{} is searching.", service.label()))
        }
        ArrAction::Grab(_) => {
            s.notify(Level::Info, "Sent to the download client.");
            fetch(s, service, ArrQuery::Queue, fx);
        }
        ArrAction::RemoveFromQueue { .. } => fetch(s, service, ArrQuery::Queue, fx),
        ArrAction::SetMonitored { .. }
        | ArrAction::SetSeasonMonitored { .. }
        | ArrAction::Delete { .. } => {
            let of_service = |m: &Media| {
                matches!(
                    (m, service),
                    (Media::Movie(_), Service::Radarr) | (Media::Series(_), Service::Sonarr)
                )
            };
            let known = s
                .requests
                .managed
                .iter()
                .filter(|(_, l)| l.value.iter().flatten().any(of_service));
            for item_id in known.map(|(id, _)| id.clone()).collect::<Vec<_>>() {
                fetch(s, service, ArrQuery::Managed { item_id }, fx);
            }
        }
    }
}
