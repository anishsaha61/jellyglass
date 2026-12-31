//! Sentences about downloads and updates, shared by the screens and the notification.

use jellyglass_app::{
    arr::format::bytes,
    downloads::{Blocked, Phase, Snapshot, Status, SubtitleStatus},
    updates::Unavailable,
    AppError, AppUpdate, DownloadSummary, ServiceStop, State,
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

pub fn no_updates(why: Unavailable) -> &'static str {
    match why {
        Unavailable::ThrowawayKey => {
            "This is a test build that can't update itself: it is signed with a throw-away key, and Android only accepts an update with the same key. Install jellyglass.apk from the project's page on GitHub instead. It is a separate app: sign in there again, and downloads don't move over."
        }
    }
}

/// How the last check went, and whether that is a problem.
pub fn update_check(u: &AppUpdate, now: i64) -> (String, bool) {
    if let Some(e) = &u.check.error {
        return (e.message.clone(), true);
    }
    let Some(at) = u.check.fetched_at else { return (String::new(), false) };
    let ago = match (now - at).max(0) / 60_000 {
        0 => "just now".into(),
        m @ 1..=59 => format!("{m} min ago"),
        m @ 60..=2879 => format!("{} h ago", m / 60),
        m => format!("{} days ago", m / 1440),
    };
    let what = if u.offer().is_none() { "You have the newest version. Checked" } else { "Checked" };
    (format!("{what} {ago}."), false)
}

#[derive(Debug, PartialEq)]
pub enum Line {
    Heading(String),
    Bullet(String),
    Text(String),
}

/// The little Markdown that release notes use: headings, bullets, and lines that go on.
pub fn notes(markdown: &str) -> Vec<Line> {
    let mut out: Vec<Line> = Vec::new();
    let mut open = false;
    for raw in markdown.lines() {
        let line = raw.trim();
        let bullet = ["- ", "* "].iter().find_map(|b| line.strip_prefix(b));
        if line.is_empty() || line == "---" {
            open = false;
        } else if line.starts_with('#') {
            out.push(Line::Heading(plain(line.trim_start_matches('#').trim())));
            open = false;
        } else if let Some(t) = bullet {
            out.push(Line::Bullet(plain(t)));
            open = true;
        } else if let (true, Some(Line::Bullet(t) | Line::Text(t))) = (open, out.last_mut()) {
            t.push(' ');
            t.push_str(&plain(line));
        } else {
            out.push(Line::Text(plain(line)));
            open = true;
        }
    }
    out
}

/// Without emphasis, code marks and the addresses of links.
fn plain(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('[') {
        let link = rest[i..].split_once("](").and_then(|(label, after)| Some((&label[1..], after.split_once(')')?.1)));
        let Some((label, after)) = link.filter(|(l, _)| !l.contains(['[', ']'])) else {
            out.push_str(&rest[..=i]);
            rest = &rest[i + 1..];
            continue;
        };
        out.push_str(&rest[..i]);
        out.push_str(label);
        rest = after;
    }
    out.push_str(rest);
    out.replace("**", "").replace('`', "")
}

/// The first few points, for the small panel.
pub fn notes_preview(markdown: &str) -> String {
    let points = notes(markdown).into_iter().filter_map(|l| match l {
        Line::Bullet(t) => Some(format!("\u{2022} {t}")),
        Line::Text(t) => Some(t),
        Line::Heading(_) => None,
    });
    points.take(3).collect::<Vec<_>>().join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_notes() {
        let md = "### Added\n\n- **One** thing that\n  goes on, see [the docs](https://x.y/z).\n- `Two` [x] a[0]\n\nText.\n---\n* Three";
        let want = vec![Line::Heading("Added".into()), Line::Bullet("One thing that goes on, see the docs.".into()), Line::Bullet("Two [x] a[0]".into()), Line::Text("Text.".into()), Line::Bullet("Three".into())];
        assert_eq!(notes(md), want);
        assert_eq!(notes_preview(md), "\u{2022} One thing that goes on, see the docs.\n\u{2022} Two [x] a[0]\nText.");
        assert!(notes("").is_empty());
    }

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
