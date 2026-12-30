//! Filtering, sorting and warnings for the interactive-search list.

use std::cmp::Reverse;

use crate::types::{Protocol, Release, Service};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SortKey {
    #[default]
    Best,
    Seeders,
    Size,
    Age,
    Quality,
}

impl SortKey {
    pub const ALL: [SortKey; 5] = [
        SortKey::Best,
        SortKey::Seeders,
        SortKey::Size,
        SortKey::Age,
        SortKey::Quality,
    ];

    pub fn label(self) -> &'static str {
        match self {
            SortKey::Best => "Best match",
            SortKey::Seeders => "Seeders",
            SortKey::Size => "Size",
            SortKey::Age => "Newest",
            SortKey::Quality => "Quality",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ResolutionFilter {
    #[default]
    Any,
    Only(u32),
    /// Resolution unknown.
    Other,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Filters {
    pub protocol: Option<Protocol>,
    pub resolution: ResolutionFilter,
    pub hide_rejected: bool,
    pub text: String,
}

/// Every filter except `hide_rejected`, so the UI can count what that toggle hides.
pub fn matches_other_filters(r: &Release, f: &Filters) -> bool {
    if f.protocol.is_some_and(|p| p != r.protocol) {
        return false;
    }
    match f.resolution {
        ResolutionFilter::Only(n) if r.resolution != Some(n) => return false,
        ResolutionFilter::Other if r.resolution.is_some() => return false,
        _ => {}
    }
    let title = r.title.to_lowercase();
    f.text
        .to_lowercase()
        .split_whitespace()
        .all(|w| title.contains(w))
}

/// The filtered and sorted list.
pub fn visible<'a>(list: &'a [Release], f: &Filters, sort: SortKey) -> Vec<&'a Release> {
    let mut out: Vec<&Release> = list
        .iter()
        .filter(|r| matches_other_filters(r, f) && !(f.hide_rejected && r.rejected))
        .collect();
    match sort {
        SortKey::Best => out.sort_by_key(|r| r.index),
        SortKey::Seeders => out.sort_by_key(|r| (Reverse(r.seeders.unwrap_or(-1)), r.index)),
        SortKey::Size => out.sort_by_key(|r| (Reverse(r.size), r.index)),
        SortKey::Age => out.sort_by(|a, b| {
            let age = |r: &Release| r.age_minutes.unwrap_or(f64::INFINITY);
            age(a).total_cmp(&age(b)).then(a.index.cmp(&b.index))
        }),
        SortKey::Quality => out.sort_by_key(|r| {
            (
                Reverse(r.quality_weight.unwrap_or(-1)),
                Reverse(r.resolution.unwrap_or(0)),
                r.index,
            )
        }),
    }
    out
}

/// Resolution buckets present (largest first) and whether some releases have none.
pub fn resolutions_in(list: &[Release]) -> (Vec<u32>, bool) {
    let mut values: Vec<u32> = list.iter().filter_map(|r| r.resolution).collect();
    values.sort_unstable_by(|a, b| b.cmp(a));
    values.dedup();
    (values, list.iter().any(|r| r.resolution.is_none()))
}

pub fn protocols_in(list: &[Release]) -> Vec<Protocol> {
    [Protocol::Torrent, Protocol::Usenet]
        .into_iter()
        .filter(|p| list.iter().any(|r| r.protocol == *p))
        .collect()
}

/// Ask "grab anyway?" first.
pub fn needs_confirm(r: &Release) -> bool {
    r.rejected || r.download_allowed == Some(false)
}

pub fn warning_reasons(r: &Release, service: Service) -> Vec<String> {
    let mut out = r.rejections.clone();
    if r.download_allowed == Some(false) {
        out.push(format!(
            "{} could not match this release to what you searched for",
            service.label()
        ));
    }
    if out.is_empty() && r.rejected {
        out.push("No reason given".into());
    }
    out
}
