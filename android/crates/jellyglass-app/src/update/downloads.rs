use super::*;
use crate::codec::OfflineItem;
use jellyglass_downloads::{Blocked, Event, RecoveryIssue, Snapshot, Status};

pub(super) fn step(s: &mut State, msg: Msg, fx: &mut Fx) {
    match msg {
        Msg::AddDownload { item_id } => {
            if s.account.is_none() {
                s.notify(Level::Error, "Sign in to download.");
            } else if s.downloads.job_for(&item_id).is_some() {
                s.notify(Level::Info, "This is already in your downloads.");
            } else if s.downloads.adding.insert(item_id.clone()) {
                s.downloads.stopped = None;
                fx.push(Effect::AddDownload { item_id });
            }
        }
        Msg::DownloadAdded { item_id, result } => {
            s.downloads.adding.remove(&item_id);
            if let Err(e) = result {
                s.notify(
                    Level::Error,
                    format!("Couldn't start the download. {}", e.message),
                );
            }
        }
        Msg::Download(cmd) => {
            if matches!(
                cmd,
                DownloadCmd::Resume(_) | DownloadCmd::ResumeAll | DownloadCmd::Restart(_)
            ) {
                s.downloads.stopped = None;
            }
            fx.push(Effect::Download(cmd));
        }
        Msg::DownloadFailed(e) => s.notify(Level::Error, e.message),
        Msg::Jobs { jobs, issues, idle } => set_jobs(s, jobs, issues, idle, fx),
        Msg::DownloadEvent(event) => match event {
            Event::Changed { job } => {
                let done = job.status == Status::Completed;
                put_job(s, *job);
                service(s, false, fx);
                if done {
                    sync(s, false, fx); // the network is evidently there
                }
            }
            Event::Progress { job } => put_job(s, *job),
            Event::Removed { id } => {
                s.downloads.jobs.retain(|j| j.id != id);
                s.downloads.issues.retain(|i| i.id != id);
                s.downloads.items.remove(&id);
            }
            // Something may have been added since: ask for the current state before stopping.
            Event::Idle => fx.push(Effect::Download(DownloadCmd::Refresh)),
        },
        Msg::DownloadServiceStarted => {
            s.downloads.service = ServiceState::On;
            s.downloads.stopped = None;
            fx.push(Effect::Download(DownloadCmd::Enable(true)));
        }
        Msg::DownloadServiceStopped(why) => {
            s.downloads.service = ServiceState::Off;
            s.downloads.stopped = Some(why);
            fx.push(Effect::Download(DownloadCmd::Enable(false)));
        }
        _ => {}
    }
}

fn put_job(s: &mut State, job: Snapshot) {
    let d = &mut s.downloads;
    if !d.items.contains_key(&job.id) {
        if let Some(mut o) = OfflineItem::decode(&job.metadata) {
            if let Some(p) = s.pending.get(&o.item.id) {
                set_progress(&mut o.item, p.position_ticks, p.played);
            }
            d.items.insert(job.id.clone(), o);
        }
    }
    match d.jobs.iter_mut().find(|j| j.id == job.id) {
        Some(old) => *old = job,
        None => d.jobs.push(job),
    }
}

pub(super) fn set_jobs(
    s: &mut State,
    jobs: Vec<Snapshot>,
    issues: Vec<RecoveryIssue>,
    idle: bool,
    fx: &mut Fx,
) {
    s.downloads
        .items
        .retain(|id, _| jobs.iter().any(|j| j.id == *id));
    s.downloads.jobs.clear();
    s.downloads.issues = issues;
    for j in jobs {
        put_job(s, j);
    }
    service(s, idle, fx);
}

/// The foreground service runs exactly while there is something to download. It can only be started
/// while the app is on screen.
fn service(s: &mut State, idle: bool, fx: &mut Fx) {
    let d = &mut s.downloads;
    let wanted = d.jobs.iter().any(|j| match j.status {
        Status::Running => true,
        Status::Queued => j.blocked != Some(Blocked::NoServer),
        _ => false,
    });
    match d.service {
        ServiceState::Off if wanted && s.visible && d.stopped.is_none() => {
            d.service = ServiceState::Starting;
            fx.push(Effect::DownloadService(true));
        }
        ServiceState::On if idle && !wanted => {
            d.service = ServiceState::Off;
            fx.push(Effect::Download(DownloadCmd::Enable(false)));
            fx.push(Effect::DownloadService(false));
        }
        _ => {}
    }
}
