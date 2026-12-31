use super::*;
use jellyglass_seerr::{Kind, Requested, Row};

/// Load the rows of the home page. What is there stays until the answer.
pub(super) fn rows(s: &mut State, fx: &mut Fx) {
    if s.seerr.config.is_none() {
        return;
    }
    for row in Row::ALL {
        // A slow server must not collect a line of requests.
        if s.seerr.row(row).refreshing {
            continue;
        }
        let generation = s.next();
        s.seerr.rows[row as usize].begin(generation);
        fx.push(Effect::SeerrRow { generation, row });
    }
}

pub(super) fn load(s: &mut State, kind: Kind, id: i64, fx: &mut Fx) {
    if s.seerr.config.is_none() {
        return;
    }
    let generation = s.next();
    s.seerr.details.entry((kind, id)).or_default().begin(generation);
    fx.push(Effect::SeerrTitle { generation, kind, id });
}

/// Everything known came from the previous server.
fn forget(s: &mut State, config: Option<SeerrInfo>) {
    let setup = s.next();
    s.seerr = Seerr {
        config,
        test: std::mem::take(&mut s.seerr.test),
        setup,
        ..Default::default()
    };
    s.nav.overlays.retain(|o| !matches!(o, Overlay::Seerr { .. }));
}

pub(super) fn step(s: &mut State, msg: Msg, fx: &mut Fx) {
    match msg {
        Msg::SaveSeerr { url, api_key } => {
            let generation = s.next();
            s.seerr.test.begin(generation);
            fx.push(Effect::SaveSeerr {
                generation,
                url,
                api_key,
            });
        }
        Msg::SeerrSaved {
            generation,
            result,
            at,
        } => {
            let (test, info) = match result {
                Ok((test, info)) => (Ok(test), Some(info)),
                Err(e) => (Err(e), None),
            };
            if s.seerr.test.finish(generation, test, at) && info.is_some() {
                forget(s, info);
                rows(s, fx);
            }
        }
        Msg::ForgetSeerr => {
            s.seerr.test = Load::default();
            forget(s, None);
            fx.push(Effect::ForgetSeerr);
        }
        Msg::SeerrRow {
            generation,
            row,
            result,
            at,
        } => {
            s.seerr.rows[row as usize].finish(generation, result, at);
        }
        Msg::LoadSeerr { kind, id } => load(s, kind, id, fx),
        Msg::SeerrLoaded {
            generation,
            kind,
            id,
            result,
            at,
        } => {
            if let Some(l) = s.seerr.details.get_mut(&(kind, id)) {
                l.finish(generation, result.map(|d| *d), at);
            }
        }
        Msg::RequestSeerr { kind, id, seasons } => {
            // Never saved for later, and never twice at a time.
            if s.seerr.config.is_some() && s.seerr.busy.insert((kind, id)) {
                fx.push(Effect::SeerrRequest {
                    setup: s.seerr.setup,
                    kind,
                    id,
                    seasons,
                });
            }
        }
        Msg::SeerrRequested {
            setup,
            kind,
            id,
            result,
        } => {
            if setup != s.seerr.setup {
                return;
            }
            s.seerr.busy.remove(&(kind, id));
            match result {
                Ok(Requested::Waiting) => {
                    s.notify(Level::Info, "Requested. It waits for approval in Seerr.")
                }
                Ok(Requested::Approved) => s.notify(Level::Info, "Requested."),
                Err(e) => s.notify(Level::Error, e.message),
            }
            // Also after a failure: "already requested" means what is on screen is old.
            load(s, kind, id, fx);
            for row in &mut s.seerr.rows {
                row.refreshing = false; // an answer from before the request is out of date
            }
            rows(s, fx);
        }
        _ => {}
    }
}
