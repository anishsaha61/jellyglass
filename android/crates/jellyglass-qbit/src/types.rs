use serde_json::{Map, Value};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
    fmt,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Server {
    /// "v5.1.4"
    pub version: String,
    /// It asked this phone for no password.
    pub open: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum TorrentState {
    Downloading,
    /// A magnet link whose file list is not known yet.
    Metadata,
    /// Downloading, but nobody is sending.
    Stalled,
    QueuedDownload,
    Seeding,
    /// Seeding, but nobody is asking.
    Idle,
    QueuedSeed,
    Paused,
    /// Complete and stopped.
    Finished,
    Checking,
    Moving,
    MissingFiles,
    Error,
    #[default]
    Unknown,
}

impl TorrentState {
    fn parse(s: &str) -> Self {
        match s {
            "downloading" | "forcedDL" | "allocating" => Self::Downloading,
            "metaDL" | "forcedMetaDL" => Self::Metadata,
            "stalledDL" => Self::Stalled,
            "queuedDL" => Self::QueuedDownload,
            "uploading" | "forcedUP" => Self::Seeding,
            "stalledUP" => Self::Idle,
            "queuedUP" => Self::QueuedSeed,
            "pausedDL" | "stoppedDL" => Self::Paused,
            "pausedUP" | "stoppedUP" => Self::Finished,
            "checkingDL" | "checkingUP" | "checkingResumeData" | "queuedForChecking" => {
                Self::Checking
            }
            "moving" => Self::Moving,
            "missingFiles" => Self::MissingFiles,
            "error" => Self::Error,
            _ => Self::Unknown,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Downloading => "Downloading",
            Self::Metadata => "Getting details",
            Self::Stalled => "Stalled",
            Self::QueuedDownload | Self::QueuedSeed => "Queued",
            Self::Seeding => "Seeding",
            Self::Idle => "Seeding, idle",
            Self::Paused => "Paused",
            Self::Finished => "Finished",
            Self::Checking => "Checking",
            Self::Moving => "Moving files",
            Self::MissingFiles => "Files are missing",
            Self::Error => "Error",
            Self::Unknown => "Unknown",
        }
    }

    pub fn is_stopped(self) -> bool {
        matches!(self, Self::Paused | Self::Finished)
    }

    pub fn is_error(self) -> bool {
        matches!(self, Self::Error | Self::MissingFiles)
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Torrent {
    pub hash: String,
    pub name: String,
    pub state: TorrentState,
    /// 0 to 1.
    pub progress: f64,
    /// Bytes of the files that were chosen.
    pub size: u64,
    pub downloaded: u64,
    pub uploaded: u64,
    pub down_speed: u64,
    pub up_speed: u64,
    pub eta_seconds: Option<u64>,
    /// Connected, and in the whole swarm if a tracker said so.
    pub seeds: u64,
    pub seeds_total: Option<u64>,
    pub peers: u64,
    pub peers_total: Option<u64>,
    /// `None`: infinite, or not known.
    pub ratio: Option<f64>,
    pub category: String,
    pub save_path: String,
    /// Unix seconds.
    pub added_on: i64,
    /// From 1. `None`: not in the queue.
    pub queue_position: Option<u64>,
    pub force_start: bool,
    /// Bytes per second. `None`: no limit of its own.
    pub down_limit: Option<u64>,
    pub up_limit: Option<u64>,
}

/// qBittorrent's "unknown": 100 days.
const NO_ETA: i64 = 8_640_000;

fn positive(v: &Value) -> Option<u64> {
    v.as_i64().filter(|n| *n > 0).map(|n| n as u64)
}

fn count(v: &Value) -> u64 {
    positive(v).unwrap_or(0)
}

fn string(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_owned()
}

impl Torrent {
    /// Take over the fields that are there.
    fn merge(&mut self, fields: &Map<String, Value>) {
        for (key, v) in fields {
            match key.as_str() {
                "name" => self.name = string(v),
                "state" => self.state = TorrentState::parse(v.as_str().unwrap_or_default()),
                "progress" => self.progress = v.as_f64().unwrap_or(0.0).clamp(0.0, 1.0),
                "size" => self.size = count(v),
                "downloaded" => self.downloaded = count(v),
                "uploaded" => self.uploaded = count(v),
                "dlspeed" => self.down_speed = count(v),
                "upspeed" => self.up_speed = count(v),
                "eta" => {
                    self.eta_seconds = v
                        .as_i64()
                        .filter(|n| (0..NO_ETA).contains(n))
                        .map(|n| n as u64)
                }
                "num_seeds" => self.seeds = count(v),
                "num_complete" => self.seeds_total = positive(v),
                "num_leechs" => self.peers = count(v),
                "num_incomplete" => self.peers_total = positive(v),
                "ratio" => self.ratio = v.as_f64().filter(|r| *r >= 0.0),
                "category" => self.category = string(v),
                "save_path" => self.save_path = string(v),
                "added_on" => self.added_on = v.as_i64().unwrap_or(0),
                "priority" => self.queue_position = positive(v),
                "force_start" => self.force_start = v.as_bool().unwrap_or(false),
                "dl_limit" => self.down_limit = positive(v),
                "up_limit" => self.up_limit = positive(v),
                _ => {}
            }
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Totals {
    pub down_speed: u64,
    pub up_speed: u64,
    /// The limits in force: the alternative ones while those are on.
    pub down_limit: Option<u64>,
    pub up_limit: Option<u64>,
    pub alternative_limits: bool,
    /// Without it torrents have no order and can't be moved.
    pub queueing: bool,
    pub free_space: Option<u64>,
    /// "connected", "firewalled" or "disconnected".
    pub connection: String,
}

/// One answer of `sync/maindata`: everything, or what changed since the answer with the id asked for.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Delta {
    rid: i64,
    full: bool,
    torrents: Map<String, Value>,
    torrents_removed: Vec<String>,
    categories: Vec<String>,
    categories_removed: Vec<String>,
    totals: Map<String, Value>,
}

impl Delta {
    /// `None` if it does not look like one.
    pub fn parse(mut v: Value) -> Option<Self> {
        let rid = v.get("rid")?.as_i64()?;
        let mut object = |key: &str| match v.get_mut(key).map(Value::take) {
            Some(Value::Object(m)) => m,
            _ => Map::new(),
        };
        let (torrents, categories, totals) = (
            object("torrents"),
            object("categories"),
            object("server_state"),
        );
        let list = |key: &str| {
            let items = v.get(key).and_then(Value::as_array).into_iter().flatten();
            items
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        Some(Self {
            rid,
            full: v.get("full_update").and_then(Value::as_bool) == Some(true),
            torrents,
            torrents_removed: list("torrents_removed"),
            categories: categories.into_iter().map(|(name, _)| name).collect(),
            categories_removed: list("categories_removed"),
            totals,
        })
    }
}

/// The torrents as far as they are known, built from [`Delta`]s.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Main {
    /// Of the newest answer applied. Ask for changes since this one. 0: send everything.
    pub rid: i64,
    pub torrents: BTreeMap<String, Torrent>,
    pub categories: BTreeSet<String>,
    pub totals: Totals,
}

impl Main {
    pub fn apply(&mut self, d: Delta) {
        if d.full {
            *self = Self::default();
        }
        self.rid = d.rid;
        for (hash, fields) in &d.torrents {
            let Some(fields) = fields.as_object() else {
                continue;
            };
            let torrent = self
                .torrents
                .entry(hash.clone())
                .or_insert_with(|| Torrent {
                    hash: hash.clone(),
                    ..Default::default()
                });
            torrent.merge(fields);
        }
        for hash in &d.torrents_removed {
            self.torrents.remove(hash);
        }
        self.categories.extend(d.categories);
        for name in &d.categories_removed {
            self.categories.remove(name);
        }
        let t = &mut self.totals;
        for (key, v) in &d.totals {
            match key.as_str() {
                "dl_info_speed" => t.down_speed = count(v),
                "up_info_speed" => t.up_speed = count(v),
                "dl_rate_limit" => t.down_limit = positive(v),
                "up_rate_limit" => t.up_limit = positive(v),
                "use_alt_speed_limits" => t.alternative_limits = v.as_bool().unwrap_or(false),
                "queueing" => t.queueing = v.as_bool().unwrap_or(false),
                "free_space_on_disk" => t.free_space = positive(v),
                "connection_status" => t.connection = string(v),
                _ => {}
            }
        }
    }

    pub fn count(&self, filter: Filter) -> usize {
        self.torrents.values().filter(|t| filter.takes(t)).count()
    }

    pub fn list(&self, filter: Filter, sort: Sort, reversed: bool) -> Vec<&Torrent> {
        let mut out: Vec<&Torrent> = self.torrents.values().filter(|t| filter.takes(t)).collect();
        out.sort_by(|a, b| {
            let order = sort.compare(a, b);
            let order = if reversed { order.reverse() } else { order };
            order
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                .then_with(|| a.hash.cmp(&b.hash))
        });
        out
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum Filter {
    #[default]
    All,
    Downloading,
    Seeding,
    Paused,
    Errored,
}

impl Filter {
    pub const ALL: [Self; 5] = [
        Self::All,
        Self::Downloading,
        Self::Seeding,
        Self::Paused,
        Self::Errored,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Downloading => "Downloading",
            Self::Seeding => "Seeding",
            Self::Paused => "Paused",
            Self::Errored => "Errors",
        }
    }

    fn takes(self, t: &Torrent) -> bool {
        use TorrentState as S;
        let running = !t.state.is_stopped() && !t.state.is_error();
        match self {
            Self::All => true,
            Self::Downloading => match t.state {
                S::Seeding | S::Idle | S::QueuedSeed => false,
                S::Downloading | S::Metadata | S::Stalled | S::QueuedDownload => true,
                _ => running && t.progress < 1.0,
            },
            Self::Seeding => match t.state {
                S::Seeding | S::Idle | S::QueuedSeed => true,
                S::Checking | S::Moving => t.progress >= 1.0,
                _ => false,
            },
            Self::Paused => t.state.is_stopped(),
            Self::Errored => t.state.is_error(),
        }
    }
}

/// Each with the end first that is usually wanted.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum Sort {
    /// Newest first.
    #[default]
    Added,
    Name,
    /// Fastest first.
    Speed,
    /// Nearest to complete first.
    Progress,
    /// Soonest first, unknown last.
    TimeLeft,
    /// Largest first.
    Size,
}

impl Sort {
    pub const ALL: [Self; 6] = [
        Self::Added,
        Self::Name,
        Self::Speed,
        Self::Progress,
        Self::TimeLeft,
        Self::Size,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Added => "Added",
            Self::Name => "Name",
            Self::Speed => "Speed",
            Self::Progress => "Progress",
            Self::TimeLeft => "Time left",
            Self::Size => "Size",
        }
    }

    fn compare(self, a: &Torrent, b: &Torrent) -> Ordering {
        match self {
            Self::Added => b.added_on.cmp(&a.added_on),
            Self::Name => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
            Self::Speed => (b.down_speed + b.up_speed).cmp(&(a.down_speed + a.up_speed)),
            Self::Progress => b.progress.total_cmp(&a.progress),
            Self::TimeLeft => {
                let left = |t: &Torrent| t.eta_seconds.unwrap_or(u64::MAX);
                left(a).cmp(&left(b))
            }
            Self::Size => b.size.cmp(&a.size),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct File {
    /// Path below the torrent's folder.
    pub name: String,
    pub size: u64,
    pub progress: f64,
    /// Not to be downloaded.
    pub skipped: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackerStatus {
    Off,
    NotContacted,
    Working,
    Updating,
    Failing,
}

impl TrackerStatus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Off => "Off",
            Self::NotContacted => "Not contacted yet",
            Self::Working => "Working",
            Self::Updating => "Updating",
            Self::Failing => "Not working",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tracker {
    /// Its host only: the full address of a private tracker holds the user's key.
    pub name: String,
    pub status: TrackerStatus,
    pub message: String,
    pub seeds: Option<u64>,
    pub peers: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Details {
    pub files: Vec<File>,
    pub trackers: Vec<Tracker>,
}

fn items(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

pub(crate) fn files(v: &Value) -> Vec<File> {
    let mut out: Vec<File> = items(v)
        .map(|f| File {
            // 4.1 on Windows sends backslashes.
            name: string(&f["name"]).replace('\\', "/"),
            size: count(&f["size"]),
            progress: f["progress"].as_f64().unwrap_or(0.0).clamp(0.0, 1.0),
            skipped: f["priority"].as_i64() == Some(0),
        })
        .collect();
    // The folder that all share says nothing.
    let folder = |f: &File| f.name.split_once('/').map(|(d, _)| d.to_owned());
    if let Some(first) = out.first().and_then(folder) {
        if out.iter().all(|f| folder(f).as_ref() == Some(&first)) {
            for f in &mut out {
                f.name.drain(..=first.len());
            }
        }
    }
    out
}

pub(crate) fn trackers(v: &Value) -> Vec<Tracker> {
    let parse = |t: &Value| {
        let address = t["url"].as_str().unwrap_or_default();
        let name = match address
            .strip_prefix("** [")
            .and_then(|r| r.strip_suffix("] **"))
        {
            Some(built_in) => built_in.to_owned(),
            None => url::Url::parse(address)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_else(|| "Unknown".into()),
        };
        let known = |key: &str| t[key].as_i64().filter(|n| *n >= 0).map(|n| n as u64);
        Tracker {
            name,
            status: match t["status"].as_i64() {
                _ if t["updating"].as_bool() == Some(true) => TrackerStatus::Updating,
                Some(0) => TrackerStatus::Off,
                Some(2) => TrackerStatus::Working,
                Some(3) => TrackerStatus::Updating,
                Some(4..) => TrackerStatus::Failing,
                _ => TrackerStatus::NotContacted,
            },
            message: string(&t["msg"]),
            seeds: known("num_seeds"),
            peers: known("num_leeches"),
        }
    };
    items(v).map(parse).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Direction {
    Down,
    Up,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QueueMove {
    Top,
    Up,
    Down,
    Bottom,
}

/// Bytes per second, `None` for no limit.
pub type Limit = Option<u64>;

#[derive(Clone, PartialEq, Eq)]
pub enum Action {
    Pause(String),
    Resume(String),
    ForceStart {
        hash: String,
        on: bool,
    },
    Recheck(String),
    Reannounce(String),
    Delete {
        hash: String,
        files: bool,
    },
    Move {
        hash: String,
        to: QueueMove,
    },
    Limit {
        hash: String,
        direction: Direction,
        limit: Limit,
    },
    /// Changes the alternative limit while those are on, as qBittorrent does.
    GlobalLimit {
        direction: Direction,
        limit: Limit,
    },
    AlternativeLimits(bool),
    Add {
        link: String,
        /// Empty: none.
        category: String,
        paused: bool,
    },
}

impl Action {
    /// Names the control this belongs to. No two of the same may run at once.
    pub fn key(&self) -> String {
        match self {
            Self::Pause(h) | Self::Resume(h) => format!("run {h}"),
            Self::ForceStart { hash, .. } => format!("force {hash}"),
            Self::Recheck(h) => format!("recheck {h}"),
            Self::Reannounce(h) => format!("reannounce {h}"),
            Self::Delete { hash, .. } => format!("delete {hash}"),
            Self::Move { hash, .. } => format!("move {hash}"),
            Self::Limit {
                hash, direction, ..
            } => format!("limit {direction:?} {hash}"),
            Self::GlobalLimit { direction, .. } => format!("limit {direction:?}"),
            Self::AlternativeLimits(_) => "alternative".into(),
            Self::Add { .. } => "add".into(),
        }
    }
}

/// Without the link, which can hold the key for a private tracker.
impl fmt::Debug for Action {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.key())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn main_of(torrents: Value) -> Main {
        let mut m = Main::default();
        m.apply(
            Delta::parse(json!({ "rid": 1, "full_update": true, "torrents": torrents })).unwrap(),
        );
        m
    }

    #[test]
    fn deltas_change_only_what_they_name() {
        let mut m = Main::default();
        let full = json!({
            "rid": 1, "full_update": true,
            "torrents": { "a": { "name": "A", "state": "pausedDL", "eta": 8640000, "num_complete": -1, "dl_limit": -1, "priority": 2, "ratio": -1 }, "b": { "name": "B" } },
            "categories": { "tv": { "name": "tv", "savePath": "" }, "old": {} },
            "server_state": { "dl_info_speed": 5, "queueing": true, "dl_rate_limit": 0 },
        });
        m.apply(Delta::parse(full).unwrap());
        let a = &m.torrents["a"];
        assert_eq!(
            (a.state, a.eta_seconds, a.seeds_total, a.down_limit, a.ratio),
            (TorrentState::Paused, None, None, None, None)
        );
        let part = json!({ "rid": 2, "torrents": { "a": { "state": "stoppedUP", "eta": 60 } }, "torrents_removed": ["b"], "categories_removed": ["old"], "server_state": { "dl_rate_limit": 1024 } });
        m.apply(Delta::parse(part).unwrap());
        let a = &m.torrents["a"];
        assert_eq!(
            (a.name.as_str(), a.state, a.eta_seconds, a.queue_position),
            ("A", TorrentState::Finished, Some(60), Some(2))
        );
        assert_eq!(m.torrents.len(), 1);
        assert_eq!(m.categories.iter().collect::<Vec<_>>(), ["tv"]);
        assert_eq!(
            (m.rid, m.totals.down_speed, m.totals.down_limit),
            (2, 5, Some(1024))
        );
        m.apply(Delta::parse(json!({ "rid": 1, "full_update": true })).unwrap());
        assert!(m.torrents.is_empty() && !m.totals.queueing);
        assert_eq!(Delta::parse(json!({ "error": "x" })), None);
    }

    #[test]
    fn every_state_of_every_version_has_its_filter() {
        use Filter::*;
        let table = [
            ("downloading forcedDL allocating metaDL forcedMetaDL stalledDL queuedDL checkingDL checkingResumeData", 0.5, Downloading),
            ("uploading forcedUP stalledUP queuedUP checkingUP moving", 1.0, Seeding),
            ("pausedDL stoppedDL", 0.5, Paused),
            ("pausedUP stoppedUP", 1.0, Paused),
            ("error missingFiles", 0.5, Errored),
        ];
        for (states, progress, filter) in table {
            for state in states.split(' ') {
                let m = main_of(json!({ "x": { "state": state, "progress": progress } }));
                let taken: Vec<_> = Filter::ALL
                    .into_iter()
                    .filter(|f| m.count(*f) == 1)
                    .collect();
                assert_eq!(taken, [All, filter], "{state}");
                assert_ne!(m.torrents["x"].state, TorrentState::Unknown, "{state}");
            }
        }
    }

    #[test]
    fn sorts_both_ways() {
        let m = main_of(json!({
            "1": { "name": "beta", "added_on": 3, "eta": 8640000, "dlspeed": 1, "size": 5 },
            "2": { "name": "Alpha", "added_on": 1, "eta": 10, "dlspeed": 9, "size": 1 },
            "3": { "name": "gamma", "added_on": 2, "eta": 5, "upspeed": 4, "size": 9 },
        }));
        let order = |sort, reversed| {
            m.list(Filter::All, sort, reversed)
                .iter()
                .map(|t| t.hash.as_str())
                .collect::<String>()
        };
        assert_eq!(
            [
                order(Sort::Added, false),
                order(Sort::Name, false),
                order(Sort::Speed, false),
                order(Sort::TimeLeft, false),
                order(Sort::Size, false),
                order(Sort::Name, true)
            ],
            ["132", "213", "231", "321", "312", "312"]
        );
    }

    #[test]
    fn details_hide_tracker_keys_and_the_shared_folder() {
        let t = trackers(&json!([
            { "url": "** [DHT] **", "status": 2, "msg": "", "num_seeds": 1, "num_leeches": 0 },
            { "url": "https://t.example:443/SECRETKEY/announce", "status": 5, "msg": "unregistered", "num_seeds": -1 },
            { "url": "udp://x.example:80", "status": 2, "updating": true },
        ]));
        assert_eq!(
            (t[0].name.as_str(), t[0].status, t[0].seeds),
            ("DHT", TrackerStatus::Working, Some(1))
        );
        assert_eq!(
            (t[1].name.as_str(), t[1].status, t[1].seeds),
            ("t.example", TrackerStatus::Failing, None)
        );
        assert_eq!(t[2].status, TrackerStatus::Updating);
        assert!(!format!("{t:?}").contains("SECRETKEY"));
        let names = |v: Value| files(&v).into_iter().map(|f| f.name).collect::<Vec<_>>();
        assert_eq!(
            names(json!([{ "name": "D/a.mkv" }, { "name": "D/sub/é.srt" }])),
            ["a.mkv", "sub/é.srt"]
        );
        assert_eq!(
            names(json!([{ "name": "D/a" }, { "name": "E/b" }])),
            ["D/a", "E/b"]
        );
        assert_eq!(names(json!([{ "name": "one.iso" }])), ["one.iso"]);
    }

    #[test]
    fn links_are_not_printed() {
        let a = Action::Add {
            link: "https://t.example/dl?key=SECRET".into(),
            category: String::new(),
            paused: false,
        };
        assert!(!format!("{a:?}").contains("SECRET"));
    }
}
