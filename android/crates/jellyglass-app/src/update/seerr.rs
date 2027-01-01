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
    look_again(s, kind, id, fx);
    extra(s, kind, id, SeerrPart::Recommended, fx);
    extra(s, kind, id, SeerrPart::Similar, fx);
    // Last: Seerr asks other sites, which can take a while.
    extra(s, kind, id, SeerrPart::Ratings, fx);
}

/// The title alone, with what is there of it and what was requested.
fn look_again(s: &mut State, kind: Kind, id: i64, fx: &mut Fx) {
    if s.seerr.config.is_none() {
        return;
    }
    let generation = s.next();
    s.seerr.details.entry((kind, id)).or_default().begin(generation);
    fx.push(Effect::SeerrTitle { generation, kind, id });
}

fn extra(s: &mut State, kind: Kind, id: i64, part: SeerrPart, fx: &mut Fx) {
    let generation = s.next();
    let x = s.seerr.extras.entry((kind, id)).or_default();
    match part {
        SeerrPart::Ratings => x.ratings.begin(generation),
        SeerrPart::Recommended => x.recommended.begin(generation),
        SeerrPart::Similar => x.similar.begin(generation),
        SeerrPart::Collection(_) => x.collection.begin(generation),
    }
    fx.push(Effect::SeerrExtra { generation, kind, id, part });
}

fn wrong() -> AppError {
    AppError::new(ErrorKind::ServerRefused, "Seerr sent something else.", "")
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
            let Some(l) = s.seerr.details.get_mut(&(kind, id)) else {
                return;
            };
            if !l.finish(generation, result.map(|d| *d), at) {
                return;
            }
            let collection = l.value.as_ref().and_then(|d| d.about.collection.as_ref());
            if let Some(number) = collection.map(|c| c.0) {
                extra(s, kind, id, SeerrPart::Collection(number), fx);
            }
        }
        Msg::SeerrExtra {
            generation,
            kind,
            id,
            part,
            result,
            at,
        } => {
            let Some(x) = s.seerr.extras.get_mut(&(kind, id)) else {
                return;
            };
            // An error lands where its part belongs; the page then leaves that part out.
            match part {
                SeerrPart::Ratings => {
                    let result = result.and_then(|e| match e {
                        SeerrExtra::Ratings(r) => Ok(r),
                        _ => Err(wrong()),
                    });
                    x.ratings.finish(generation, result, at);
                }
                SeerrPart::Recommended | SeerrPart::Similar => {
                    let result = result.and_then(|e| match e {
                        SeerrExtra::Titles(t) => Ok(t),
                        _ => Err(wrong()),
                    });
                    let load = match part {
                        SeerrPart::Similar => &mut x.similar,
                        _ => &mut x.recommended,
                    };
                    load.finish(generation, result, at);
                }
                SeerrPart::Collection(_) => {
                    let result = result.and_then(|e| match e {
                        SeerrExtra::Collection(c) => Ok(c),
                        _ => Err(wrong()),
                    });
                    x.collection.finish(generation, result, at);
                }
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
            look_again(s, kind, id, fx);
            // The pages below it show the title in their rows.
            let below: Vec<(Kind, i64)> = s
                .nav
                .overlays
                .iter()
                .filter_map(|o| match *o {
                    Overlay::Seerr { kind, id } => Some((kind, id)),
                    _ => None,
                })
                .filter(|o| *o != (kind, id))
                .collect();
            for (kind, id) in below {
                load(s, kind, id, fx);
            }
            for row in &mut s.seerr.rows {
                row.refreshing = false; // an answer from before the request is out of date
            }
            rows(s, fx);
        }
        _ => {}
    }
}
