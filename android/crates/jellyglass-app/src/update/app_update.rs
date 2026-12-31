//! New versions of the app itself. GitHub is asked when the app comes to the front, at most twice a
//! day, or when the user says so. Nothing is downloaded or installed without a tap on "Update".

use super::*;
use jellyglass_updates::{unavailable, Package, Release};

const HOUR: i64 = 3_600_000;
const EVERY: i64 = 12 * HOUR;
const AFTER_FAILURE: i64 = HOUR / 4;
const REMIND: i64 = 24 * HOUR;

/// At startup. What was saved may be from before an update.
pub(super) fn load(s: &mut State, installed: Option<Package>, mut saved: SavedUpdate, fx: &mut Fx) {
    let Some(installed) = installed else { return };
    let u = &mut s.app_update;
    u.unavailable = unavailable(&installed);
    if u.unavailable.is_none() {
        if !saved.offer.as_ref().is_some_and(|r| r.updates(&installed)) {
            saved.offer = None;
            saved.wanted = false;
        }
        u.check.fetched_at = saved.checked_at;
        fx.push(Effect::CleanAppUpdates(saved.offer.clone()));
    }
    u.installed = Some(installed);
    u.saved = saved;
    if s.visible {
        shown(s, fx);
    }
}

fn enabled(s: &State) -> bool {
    s.app_update.installed.is_some() && s.app_update.unavailable.is_none()
}

/// The app came to the front.
pub(super) fn shown(s: &mut State, fx: &mut Fx) {
    if !enabled(s) {
        return;
    }
    // Back from Android's settings, perhaps.
    if s.app_update.stage == UpdateStage::NeedsPermission {
        return install(s, fx);
    }
    // The process ended in the middle, e.g. because Android restarts apps that may now install others.
    if s.app_update.saved.wanted && s.app_update.stage == UpdateStage::Idle {
        download(s, false, fx);
    }
    check(s, s.app_update.saved.next_check, fx);
}

fn check(s: &mut State, not_before: i64, fx: &mut Fx) {
    if !s.app_update.check.refreshing {
        let generation = s.next();
        s.app_update.check.begin(generation);
        fx.push(Effect::CheckAppUpdate {
            generation,
            not_before,
        });
    }
}

fn save(s: &State, fx: &mut Fx) {
    fx.push(Effect::SaveAppUpdate(s.app_update.saved.clone()));
}

fn download(s: &mut State, straight_on: bool, fx: &mut Fx) {
    let Some(release) = s.app_update.saved.offer.clone() else {
        return;
    };
    let generation = s.next();
    let u = &mut s.app_update;
    u.generation = generation;
    u.stage = UpdateStage::Downloading { done: 0 };
    u.straight_on = straight_on;
    u.prompt = true;
    fx.push(Effect::DownloadAppUpdate {
        generation,
        release,
    });
}

fn install(s: &mut State, fx: &mut Fx) {
    s.app_update.stage = UpdateStage::Installing;
    s.app_update.prompt = true;
    fx.push(Effect::InstallAppUpdate);
}

pub(super) fn step(s: &mut State, msg: Msg, fx: &mut Fx) {
    if !enabled(s) {
        return;
    }
    match msg {
        Msg::AppUpdate(cmd) => command(s, cmd, fx),
        Msg::AppUpdateChecked {
            generation,
            result,
            retry_at,
            at,
        } => checked(s, generation, result, retry_at, at, fx),
        Msg::AppUpdateProgress { generation, done } => {
            let u = &mut s.app_update;
            if u.generation == generation {
                if let UpdateStage::Downloading { done: d } = &mut u.stage {
                    *d = done;
                }
            }
        }
        Msg::AppUpdateDownloaded { generation, result } => {
            let playing = s.playing.is_some() || s.preparing.is_some();
            let u = &mut s.app_update;
            if u.generation != generation || !matches!(u.stage, UpdateStage::Downloading { .. }) {
                return;
            }
            u.prompt = true;
            match result {
                Err(e) => failed(s, e, fx),
                // Never in the middle of a film: installing ends the app.
                Ok(()) if u.straight_on && s.visible && !playing => install(s, fx),
                Ok(()) => u.stage = UpdateStage::Ready,
            }
        }
        Msg::AppInstall(result) => {
            if s.app_update.stage != UpdateStage::Installing {
                return;
            }
            s.app_update.prompt = true;
            match result {
                InstallResult::NeedsPermission => s.app_update.stage = UpdateStage::NeedsPermission,
                InstallResult::Declined => {
                    s.app_update.stage = UpdateStage::Ready;
                    s.app_update.saved.wanted = false;
                    save(s, fx);
                }
                InstallResult::Failed(e) => failed(s, e, fx),
            }
        }
        _ => {}
    }
}

/// Not tried again by itself.
fn failed(s: &mut State, e: AppError, fx: &mut Fx) {
    s.app_update.stage = UpdateStage::Failed(e);
    s.app_update.saved.wanted = false;
    save(s, fx);
}

fn command(s: &mut State, cmd: UpdateCmd, fx: &mut Fx) {
    match cmd {
        UpdateCmd::Check => {
            s.app_update.by_hand = true;
            check(s, 0, fx);
        }
        UpdateCmd::Start => {
            if s.app_update.saved.offer.is_some() && !s.app_update.is_busy() {
                s.app_update.saved.wanted = true;
                s.app_update.saved.skipped = None;
                save(s, fx);
                download(s, true, fx);
            }
        }
        UpdateCmd::Hide => s.app_update.prompt = false,
        UpdateCmd::Later(at) => {
            s.app_update.saved.remind_at = at + REMIND;
            put_off(s, fx);
        }
        UpdateCmd::Skip => {
            s.app_update.saved.skipped = s.app_update.offer().map(|r| r.version.clone());
            put_off(s, fx);
        }
        UpdateCmd::Cancel => {
            put_off(s, fx);
            s.app_update.prompt = true; // back to the offer
        }
        UpdateCmd::Install => {
            if s.app_update.stage == UpdateStage::Ready {
                install(s, fx);
            }
        }
        UpdateCmd::OpenPermission => {
            if s.app_update.stage == UpdateStage::NeedsPermission {
                fx.push(Effect::AskInstallPermission);
            }
        }
    }
}

/// Back to the mere offer. A finished file stays for next time.
fn put_off(s: &mut State, fx: &mut Fx) {
    let u = &mut s.app_update;
    if matches!(
        u.stage,
        UpdateStage::Downloading { .. } | UpdateStage::Installing
    ) {
        fx.push(Effect::CancelAppUpdate);
    }
    u.stage = UpdateStage::Idle;
    u.saved.wanted = false;
    u.prompt = false;
    save(s, fx);
}

fn checked(
    s: &mut State,
    generation: u64,
    result: Result<Checked, AppError>,
    retry_at: Option<i64>,
    at: i64,
    fx: &mut Fx,
) {
    let u = &mut s.app_update;
    if !u.check.awaits(generation) {
        return;
    }
    // "Check for updates" was tapped while the automatic check found that it is not time yet.
    let by_hand = std::mem::take(&mut u.by_hand);
    if by_hand && result == Ok(Checked::NotDue) {
        u.check.refreshing = false;
        u.by_hand = true;
        return check(s, 0, fx);
    }
    match result {
        Ok(Checked::NotDue) => u.check.refreshing = false,
        Ok(Checked::Asked(found)) => {
            u.check.finish(generation, Ok(()), at);
            u.saved.checked_at = Some(at);
            u.saved.next_check = at + EVERY;
            if !u.is_busy() {
                if version(&found) != version(&u.saved.offer) {
                    u.stage = UpdateStage::Idle;
                    u.saved.wanted = false;
                    u.saved.remind_at = 0;
                    u.prompt = false;
                }
                u.saved.offer = found;
            }
            save(s, fx);
        }
        Err(e) => {
            u.check.finish(generation, Err(e), at);
            u.saved.next_check = retry_at.unwrap_or(at + AFTER_FAILURE).clamp(at, at + EVERY);
            save(s, fx);
        }
    }
    let u = &mut s.app_update;
    if let Some(offer) = &u.saved.offer {
        // A clock that was set back must not silence it for long.
        let due = at >= u.saved.remind_at || u.saved.remind_at > at + REMIND;
        u.prompt |= due && u.saved.skipped.as_ref() != Some(&offer.version);
    }
}

fn version(r: &Option<Release>) -> Option<&str> {
    r.as_ref().map(|r| r.version.as_str())
}
