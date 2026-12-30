//! Watch state rules: when a play counts, and how queued progress meets the server's.
//!
//! Checked in Jellyfin's source at tag v12.4 (`ItemsController.UpdateItemUserData`,
//! `UserDataManager`), not against a running server:
//! - `POST /UserItems/{id}/UserData` changes only the fields that are sent and stores the
//!   `LastPlayedDate` it is given. A Stopped report would stamp the current time instead.
//! - It applies none of the "5 % / 90 %" rules and does not touch a series' episodes, so both are
//!   done here.
//! - It cannot clear a date, and it leaves `PlayCount` alone.
//! - For a film with several versions, the date we read back is that of the version played last.

use chrono::{DateTime, SecondsFormat};
use jellyglass_core::models::TICKS_PER_MS;
use jellyglass_store::Progress;
use serde::Deserialize;
use serde_json::{json, Value};

/// The server's own settings; the defaults are Jellyfin's. Any signed-in user may read them.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Thresholds {
    pub min_resume_pct: f64,
    pub max_resume_pct: f64,
    pub min_resume_duration_seconds: i64,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            min_resume_pct: 5.0,
            max_resume_pct: 90.0,
            min_resume_duration_seconds: 300,
        }
    }
}

/// What a play that ended at `position_ms` means: `(resume position in ticks, played)`.
/// `None`: too short to count, keep whatever was known before. `played` is only ever set, never
/// cleared: watching half of a film again leaves it watched, as on the server.
pub fn judge(
    position_ms: i64,
    duration_ms: Option<i64>,
    t: &Thresholds,
) -> Option<(i64, Option<bool>)> {
    if position_ms <= 0 {
        return None;
    }
    let undecided = Some((position_ms * TICKS_PER_MS, None));
    let Some(total) = duration_ms.filter(|d| *d > 0) else {
        return undecided;
    };
    let pct = position_ms as f64 * 100.0 / total as f64;
    if pct < t.min_resume_pct {
        None
    } else if pct > t.max_resume_pct
        || position_ms >= total - 1000
        || total < t.min_resume_duration_seconds * 1000
    {
        Some((0, Some(true)))
    } else {
        undecided
    }
}

/// The part of `GET /Items/{id}` that matters here.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct ServerItem {
    pub run_time_ticks: Option<i64>,
    pub user_data: Option<ServerUserData>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub(crate) struct ServerUserData {
    pub last_played_date: Option<String>,
}

/// The body to send, or `None` when the server's state is newer or the play was too short.
pub(crate) fn reconcile(row: &Progress, server: &ServerItem, t: &Thresholds) -> Option<Value> {
    let last = server
        .user_data
        .as_ref()
        .and_then(|u| u.last_played_date.as_deref());
    let last = last
        .and_then(|d| DateTime::parse_from_rfc3339(d).ok())
        .map(|d| d.timestamp_millis());
    // Equal: ours, from an earlier attempt whose answer got lost.
    if last.is_some_and(|l| l >= row.occurred_at) {
        return None;
    }
    let (ticks, played) = if row.position_ticks > 0 {
        let duration = server.run_time_ticks.map(|r| r / TICKS_PER_MS);
        match (
            judge(row.position_ticks / TICKS_PER_MS, duration, t),
            row.played,
        ) {
            (Some((_, None)), played) => (row.position_ticks, played),
            (Some((ticks, played)), _) => (ticks, played),
            (None, None) => return None,
            (None, played) => (0, played),
        }
    } else {
        (0, row.played)
    };
    let date = DateTime::from_timestamp_millis(row.occurred_at)?
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut body = json!({ "PlaybackPositionTicks": ticks, "LastPlayedDate": date });
    if let Some(p) = played {
        body["Played"] = p.into();
    }
    Some(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILM: Option<i64> = Some(6_000_000); // 100 min

    #[test]
    fn plays_are_judged_like_the_server_does() {
        let j = |ms, total| judge(ms, total, &Thresholds::default());
        assert_eq!(j(0, FILM), None);
        assert_eq!(j(299_999, FILM), None, "under 5 %");
        assert_eq!(j(300_000, FILM), Some((3_000_000_000, None)));
        assert_eq!(
            j(5_400_000, FILM),
            Some((54_000_000_000, None)),
            "exactly 90 % is not over 90 %"
        );
        assert_eq!(j(5_400_001, FILM), Some((0, Some(true))));
        assert_eq!(
            j(100_000, Some(200_000)),
            Some((0, Some(true))),
            "short clips have no resume point"
        );
        assert_eq!(j(1000, None), Some((10_000_000, None)));
    }

    fn row(ticks: i64, played: Option<bool>) -> Progress {
        // 2026-12-30T10:00:00.123Z
        Progress {
            server_id: "s".into(),
            user_id: "u".into(),
            item_id: "i".into(),
            position_ticks: ticks,
            played,
            occurred_at: 1_798_624_800_123,
        }
    }

    fn server(date: Option<&str>) -> ServerItem {
        ServerItem {
            run_time_ticks: Some(60_000_000_000),
            user_data: Some(ServerUserData {
                last_played_date: date.map(Into::into),
            }),
        }
    }

    fn send(row: &Progress, server: &ServerItem) -> Option<Value> {
        reconcile(row, server, &Thresholds::default())
    }

    #[test]
    fn the_newer_side_wins() {
        let r = row(30_000_000_000, None);
        let ours = Some(
            json!({ "PlaybackPositionTicks": 30_000_000_000i64, "LastPlayedDate": "2026-12-30T10:00:00.123Z" }),
        );
        assert_eq!(send(&r, &server(None)), ours);
        assert_eq!(
            send(&r, &server(Some("2026-12-30T10:00:00.1220000Z"))),
            ours
        );
        assert_eq!(
            send(&r, &server(Some("2026-12-30T10:00:00.1230000Z"))),
            None,
            "already delivered"
        );
        assert_eq!(
            send(&r, &server(Some("2026-12-30T11:00:00.0000000Z"))),
            None
        );
        assert_eq!(
            send(&r, &ServerItem::default()),
            ours,
            "no user data at all"
        );
    }

    #[test]
    fn undecided_rows_are_judged_with_the_servers_runtime() {
        assert_eq!(
            send(&row(59_000_000_000, None), &server(None)).unwrap()["Played"],
            true
        );
        assert_eq!(send(&row(1_000_000, None), &server(None)), None);
        let rewatch = send(&row(1_000_000, Some(true)), &server(None)).unwrap();
        assert_eq!(
            (&rewatch["Played"], &rewatch["PlaybackPositionTicks"]),
            (&json!(true), &json!(0))
        );
        assert_eq!(
            send(&row(0, Some(false)), &server(None)).unwrap()["Played"],
            false
        );
    }

    #[test]
    fn reads_thresholds_from_the_server_configuration() {
        let t: Thresholds = serde_json::from_str(r#"{"MaxResumePct":80,"Other":[1]}"#).unwrap();
        assert_eq!(
            t,
            Thresholds {
                max_resume_pct: 80.0,
                ..Default::default()
            }
        );
    }
}
