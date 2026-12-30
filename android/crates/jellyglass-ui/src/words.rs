//! Sentences about downloads, shared by the screens and the notification.

use jellyglass_app::{
    arr::format::bytes,
    downloads::{Blocked, Phase, Snapshot, Status, SubtitleStatus},
    AppError, DownloadSummary, ServiceStop, State,
};

pub fn time_left(seconds: u64) -> String {
    match seconds {
        0..=59 => format!("{seconds} s left"),
        60..=3599 => format!("{} min left", seconds.div_ceil(60)),
        _ => format!("{} h {} min left", seconds / 3600, seconds % 3600 / 60),
    }
}

fn amount(done: u64, total: Option<u64>) -> String {
    match total.filter(|t| *t > 0) {
        Some(t) => format!("{} of {}", bytes(done), bytes(t)),
        None => bytes(done),
    }
}

fn moving(done: u64, total: Option<u64>, speed: u64, eta: Option<u64>) -> String {
    let mut parts = vec![amount(done, total)];
    if speed > 0 {
        parts.push(format!("{}/s", bytes(speed)));
        parts.extend(eta.map(time_left));
    }
    parts.join(" \u{00b7} ")
}

/// One line on how a download is doing, and whether it is a problem.
pub fn job(s: &State, j: &Snapshot) -> (String, bool) {
    let text = match j.status {
        Status::Running if j.retrying => "Waiting for the server\u{2026}".into(),
        Status::Running => match j.phase {
            Some(Phase::Verifying) => "Checking the file\u{2026}".into(),
            Some(Phase::Subtitles) => "Getting the subtitles\u{2026}".into(),
            Some(Phase::Downloading) => moving(j.downloaded, j.total, j.bytes_per_second, j.eta_seconds),
            _ => "Preparing\u{2026}".into(),
        },
        Status::Queued => match (j.blocked, s.downloads.stopped) {
            (Some(Blocked::NoServer), _) => "Sign in to continue".into(),
            (Some(Blocked::EngineDisabled), Some(_)) => format!("Stopped at {}", amount(j.downloaded, j.total)),
            _ if j.downloaded > 0 => format!("Waiting \u{00b7} {}", amount(j.downloaded, j.total)),
            _ => "Waiting for its turn".into(),
        },
        Status::Paused if j.downloaded == 0 => "Paused".into(),
        Status::Paused => format!("Paused \u{00b7} {}", amount(j.downloaded, j.total)),
        Status::Failed => {
            let e = j.error.clone().map(AppError::from);
            return (e.map_or_else(|| "The download failed.".into(), |e| e.message), true);
        }
        Status::Completed => {
            let failed = j.subtitles.iter().filter(|s| matches!(s.status, SubtitleStatus::Failed { .. })).count();
            let size = bytes(j.total.unwrap_or(j.downloaded));
            match failed {
                0 => size,
                n => return (format!("{size} \u{00b7} {n} subtitle{} missing", if n == 1 { "" } else { "s" }), true),
            }
        }
    };
    (text, false)
}

pub fn stopped(why: ServiceStop) -> &'static str {
    match why {
        ServiceStop::TimeLimit => "Android stopped the downloads: the daily limit for work in the background was reached.",
        ServiceStop::Refused => "Android didn't allow the downloads to start.",
    }
}

/// Title, text and percent (if known) for the notification.
pub fn notification(s: &DownloadSummary) -> (String, String, Option<u32>) {
    let title = match (s.title.as_str(), s.active) {
        ("", _) => "Downloading".to_owned(),
        (t, 0 | 1) => t.to_owned(),
        (t, n) => format!("{t} and {} more", n - 1),
    };
    let total = Some(s.total).filter(|t| *t > 0);
    let text = if s.retrying { "Waiting for the server\u{2026}".into() } else { moving(s.downloaded, total, s.bytes_per_second, s.eta_seconds) };
    (title, text, total.map(|t| (s.downloaded * 100 / t).min(100) as u32))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_in_words() {
        let mut s = DownloadSummary { active: 1, title: "Film".into(), downloaded: 1 << 30, total: 4 << 30, bytes_per_second: 5 << 20, eta_seconds: Some(614), retrying: false };
        assert_eq!(notification(&s), ("Film".into(), "1.0 GB of 4.0 GB \u{b7} 5.0 MB/s \u{b7} 11 min left".into(), Some(25)));
        s.active = 3;
        s.retrying = true;
        assert_eq!(notification(&s), ("Film and 2 more".into(), "Waiting for the server\u{2026}".into(), Some(25)));
        assert_eq!(notification(&Default::default()), ("Downloading".into(), "0 B".into(), None));
        assert_eq!([time_left(59), time_left(3600), time_left(5000)], ["59 s left", "1 h 0 min left", "1 h 23 min left"]);
    }
}
