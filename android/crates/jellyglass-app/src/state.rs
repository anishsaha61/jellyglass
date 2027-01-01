//! Everything the UI draws from. Changed only by [`crate::update`].

use crate::{
    codec::OfflineItem,
    error::{AppError, ErrorKind},
    msg::Tracks,
    nav::{Nav, Route, Tab},
};
use jellyglass_arr as arr;
use jellyglass_core::{
    models::{ImageRef, Item, Kind, TICKS_PER_MS},
    playback::Conversion,
};
use jellyglass_downloads::{RecoveryIssue, Snapshot, Status};
use jellyglass_qbit as qbit;
use jellyglass_seerr as seerr;
use jellyglass_store::{PlaybackSession, Progress};
use jellyglass_updates::{Package, Release, Unavailable};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Remote data. Old content, a running refresh and "refresh failed" can all be true at once.
#[derive(Debug, Clone, PartialEq)]
pub struct Load<T> {
    pub value: Option<T>,
    /// Unix ms. For cached content: when it was fetched, not when it was read from disk.
    pub fetched_at: Option<i64>,
    pub refreshing: bool,
    pub error: Option<AppError>,
    generation: u64,
}

impl<T> Default for Load<T> {
    fn default() -> Self {
        Self {
            value: None,
            fetched_at: None,
            refreshing: false,
            error: None,
            generation: 0,
        }
    }
}

impl<T> Load<T> {
    /// Nothing to show yet and still trying.
    pub fn is_loading(&self) -> bool {
        self.value.is_none() && self.refreshing
    }

    pub(crate) fn begin(&mut self, generation: u64) {
        self.generation = generation;
        self.refreshing = true;
    }

    pub(crate) fn awaits(&self, generation: u64) -> bool {
        self.refreshing && self.generation == generation
    }

    /// Returns false, changing nothing, when the answer belongs to an older request.
    pub(crate) fn finish(&mut self, generation: u64, result: Result<T, AppError>, at: i64) -> bool {
        if !self.awaits(generation) {
            return false;
        }
        self.refreshing = false;
        match result {
            Ok(v) => {
                self.value = Some(v);
                self.fetched_at = Some(at);
                self.error = None;
            }
            Err(e) => self.error = Some(e),
        }
        true
    }
}

// ---- account --------------------------------------------------------------------------------------

/// The signed-in user, without the token: that stays in the effect runner.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    pub server_id: String,
    pub server_url: String,
    pub server_name: String,
    pub user_id: String,
    pub user_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerFound {
    pub id: String,
    pub url: String,
    pub name: String,
    pub version: String,
}

impl ServerFound {
    /// When false, warn before asking for a password.
    pub fn is_encrypted(&self) -> bool {
        self.url.starts_with("https://")
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Login {
    pub server: Option<ServerFound>,
    pub busy: bool,
    pub error: Option<AppError>,
    /// The session ended by itself (401). Prefill the form from this.
    pub expired: Option<Account>,
    pub(crate) generation: u64,
}

/// Inferred from requests to this server, not from Android's idea of internet access.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Connection {
    #[default]
    Unknown,
    Online,
    Offline,
}

// ---- pages ----------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Collection {
    Movies,
    Shows,
    BoxSets,
    Mixed,
}

impl Collection {
    pub fn of(library: &Item) -> Self {
        match library.collection_type.as_deref() {
            Some("movies") => Self::Movies,
            Some("tvshows") => Self::Shows,
            Some("boxsets") => Self::BoxSets,
            _ => Self::Mixed,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum Sort {
    #[default]
    Name,
    Added,
    Released,
    Rating,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PageKey {
    Home,
    Library {
        id: String,
        collection: Collection,
        sort: Sort,
    },
    Item {
        id: String,
    },
    Season {
        series_id: String,
        season_id: String,
    },
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Home {
    pub libraries: Vec<Item>,
    pub resume: Vec<Item>,
    pub next_up: Vec<Item>,
    /// Library id and its newest items.
    pub latest: Vec<(String, Vec<Item>)>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Library {
    pub items: Vec<Item>,
    pub total: usize,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Detail {
    pub item: Item,
    pub seasons: Vec<Item>,
    /// The episode to continue a series with.
    pub next_up: Option<Item>,
    /// Members of a collection.
    pub children: Vec<Item>,
    pub similar: Vec<Item>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PageData {
    Home(Home),
    Library(Library),
    Item(Box<Detail>),
    Season(Vec<Item>),
}

impl PageData {
    pub(crate) fn for_each(&mut self, f: &mut dyn FnMut(&mut Item)) {
        match self {
            PageData::Home(h) => {
                let latest = h.latest.iter_mut().flat_map(|(_, v)| v);
                h.libraries
                    .iter_mut()
                    .chain(&mut h.resume)
                    .chain(&mut h.next_up)
                    .chain(latest)
                    .for_each(f)
            }
            PageData::Library(l) => l.items.iter_mut().for_each(f),
            PageData::Item(d) => {
                f(&mut d.item);
                d.seasons
                    .iter_mut()
                    .chain(&mut d.next_up)
                    .chain(&mut d.children)
                    .chain(&mut d.similar)
                    .for_each(f)
            }
            PageData::Season(v) => v.iter_mut().for_each(f),
        }
    }

    fn items(&self) -> Box<dyn Iterator<Item = &Item> + '_> {
        match self {
            PageData::Home(h) => Box::new(
                h.resume
                    .iter()
                    .chain(&h.next_up)
                    .chain(h.latest.iter().flat_map(|(_, v)| v)),
            ),
            PageData::Library(l) => Box::new(l.items.iter()),
            PageData::Item(d) => Box::new(
                std::iter::once(&d.item)
                    .chain(&d.seasons)
                    .chain(&d.next_up)
                    .chain(&d.children)
                    .chain(&d.similar),
            ),
            PageData::Season(v) => Box::new(v.iter()),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Search {
    pub term: String,
    pub results: Load<Vec<Item>>,
    pub(crate) generation: u64,
}

// ---- playback -------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Playing {
    pub session: PlaybackSession,
    pub duration_ms: Option<i64>,
    pub conversion: Conversion,
}

/// A request to play that is being worked out.
#[derive(Debug, Clone, PartialEq)]
pub struct Preparing {
    pub item_id: String,
    pub start_ms: Option<i64>,
    pub conversion: Conversion,
    pub tracks: Tracks,
    /// Rebuilding a playback for a player that outlived our process.
    pub(crate) restoring: Option<String>,
    pub(crate) local: bool,
    pub(crate) generation: u64,
}

// ---- downloads ------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ServiceState {
    #[default]
    Off,
    /// Asked Android to start it.
    Starting,
    On,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceStop {
    /// Android's six hours per day are used up. Opening the app resets them.
    TimeLimit,
    /// Android did not allow the start.
    Refused,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Downloads {
    pub jobs: Vec<Snapshot>,
    /// Item details stored with each job, by job id. Works with an empty database and no server.
    pub items: HashMap<String, OfflineItem>,
    /// Downloads whose description is unreadable: offer to delete them.
    pub issues: Vec<RecoveryIssue>,
    /// Items whose download is being set up.
    pub adding: HashSet<String>,
    pub service: ServiceState,
    /// Why downloads are standing still although jobs are queued.
    pub stopped: Option<ServiceStop>,
}

/// All unfinished downloads in one line, for the notification.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct DownloadSummary {
    /// Running or waiting.
    pub active: usize,
    pub title: String,
    pub downloaded: u64,
    /// 0: not known yet.
    pub total: u64,
    pub bytes_per_second: u64,
    pub eta_seconds: Option<u64>,
    pub retrying: bool,
}

impl Downloads {
    pub fn summary(&self) -> DownloadSummary {
        let mut s = DownloadSummary::default();
        let mut known = true;
        let running = |j: &&Snapshot| j.status == Status::Running;
        for j in self
            .jobs
            .iter()
            .filter(|j| matches!(j.status, Status::Running | Status::Queued))
        {
            s.active += 1;
            s.downloaded += j.downloaded;
            s.total += j.total.unwrap_or(0);
            known &= j.total.is_some();
            s.bytes_per_second += j.bytes_per_second;
        }
        if let Some(j) = self.jobs.iter().find(running) {
            s.title = j.title.clone();
            s.retrying = self.jobs.iter().filter(running).all(|j| j.retrying);
        }
        if !known {
            s.total = 0;
        } else {
            let left = s.total.saturating_sub(s.downloaded);
            s.eta_seconds = left.checked_div(s.bytes_per_second);
        }
        s
    }

    /// What an offline library shows: posters, stills and backgrounds, each once.
    pub(crate) fn artwork(&self) -> Vec<ImageRef> {
        let mut out: Vec<ImageRef> = Vec::new();
        for o in self.items.values() {
            let i = &o.item;
            for image in [i.poster(), i.wide(), i.backdrop()].into_iter().flatten() {
                if !out.contains(&image) {
                    out.push(image);
                }
            }
        }
        out.sort_by(|a, b| (&a.item_id, a.kind).cmp(&(&b.item_id, b.kind)));
        out
    }

    pub fn job_for(&self, item_id: &str) -> Option<&Snapshot> {
        self.jobs
            .iter()
            .find(|j| self.items.get(&j.id).is_some_and(|o| o.item.id == item_id))
    }
}

// ---- Sonarr and Radarr ----------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArrInfo {
    pub url: String,
    pub encrypted: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Media {
    Movie(Box<arr::Movie>),
    Series(Box<arr::Series>),
}

impl Media {
    /// `Some`: already in Radarr or Sonarr.
    pub fn id(&self) -> Option<i64> {
        match self {
            Media::Movie(m) => m.id,
            Media::Series(s) => s.id,
        }
    }

    pub fn title(&self) -> &str {
        match self {
            Media::Movie(m) => &m.title,
            Media::Series(s) => &s.title,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AddChoices {
    pub profiles: Vec<arr::QualityProfile>,
    pub folders: Vec<arr::RootFolder>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ArrServer {
    pub config: Option<ArrInfo>,
    /// "Test connection" and saving a new address.
    pub test: Load<arr::ConnectionTest>,
    pub queue: Load<arr::Queue>,
    pub missing: Load<arr::Missing>,
    pub calendar: Load<Vec<arr::CalendarEntry>>,
    pub lookup: Load<Vec<Media>>,
    pub choices: Load<AddChoices>,
    /// The latest request could not reach it.
    pub unreachable: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Section {
    #[default]
    Search,
    Queue,
    /// What qBittorrent is doing on the server.
    Torrents,
    Missing,
    Calendar,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Requests {
    pub radarr: ArrServer,
    pub sonarr: ArrServer,
    pub section: Section,
    pub term: String,
    /// Interactive search: what for, and the answer.
    pub releases: Option<(arr::ReleaseTarget, Load<Vec<arr::Release>>)>,
    /// By Jellyfin item id. `Some(None)`: not in Radarr/Sonarr.
    pub managed: HashMap<String, Load<Option<Media>>>,
    /// By Sonarr series id.
    pub episodes: HashMap<i64, Load<Vec<arr::Episode>>>,
    /// Button states of searches, adds and grabs, by `ArrAction::key`.
    pub sent: arr::ActionLock,
    /// Running repeatable actions (monitor, remove, delete), by `ArrAction::key`.
    pub busy: HashSet<String>,
    pub(crate) lookup_generation: u64,
    pub(crate) poll_generation: u64,
}

impl Requests {
    pub fn server(&self, s: arr::Service) -> &ArrServer {
        match s {
            arr::Service::Radarr => &self.radarr,
            arr::Service::Sonarr => &self.sonarr,
        }
    }

    pub(crate) fn server_mut(&mut self, s: arr::Service) -> &mut ArrServer {
        match s {
            arr::Service::Radarr => &mut self.radarr,
            arr::Service::Sonarr => &mut self.sonarr,
        }
    }

    /// Why actions on this server are disabled, or `None` if they are not.
    pub fn blocked(&self, s: arr::Service) -> Option<String> {
        let server = self.server(s);
        match (&server.config, server.unreachable) {
            (None, _) => Some(format!("{} is not set up. Add it in Settings.", s.label())),
            (_, true) => Some(format!(
                "Can't reach {}. Requests are not saved for later.",
                s.label()
            )),
            _ => None,
        }
    }
}

// ---- qBittorrent ----------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QbitInfo {
    pub url: String,
    pub username: String,
    pub encrypted: bool,
}

/// Followed only while the torrents are on screen. Nothing of it is written to disk.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Qbit {
    pub config: Option<QbitInfo>,
    /// "Test and save".
    pub test: Load<qbit::Server>,
    pub main: qbit::Main,
    /// How the last update of `main` went. `value` is set once there was one.
    pub sync: Load<()>,
    /// The torrent whose page is open.
    pub details: Option<(String, Load<qbit::Details>)>,
    /// Running actions, by `Action::key`. They stay until the list shows their effect.
    pub busy: HashSet<String>,
    /// Done, waiting for the next list.
    pub(crate) settling: HashSet<String>,
    /// The torrents are on screen and being followed.
    pub(crate) live: bool,
    /// Tells answers to actions of an earlier setup.
    pub(crate) setup: u64,
    pub(crate) poll_generation: u64,
    pub(crate) polls: u32,
}

impl Qbit {
    pub fn is_busy(&self, action: &qbit::Action) -> bool {
        self.busy.contains(&action.key())
    }

    /// Why nothing can be done right now, or `None`.
    pub fn blocked(&self) -> Option<&'static str> {
        match (&self.config, &self.sync.error) {
            (None, _) => Some("qBittorrent is not set up. Add it in Settings."),
            (_, Some(e)) if is_offline(e) => {
                Some("Can't reach qBittorrent. Nothing is saved for later.")
            }
            _ => None,
        }
    }
}

// ---- Seerr ----------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeerrInfo {
    pub url: String,
    pub encrypted: bool,
}

/// What the page of a title asks for besides the title itself. Each is shown if and when it comes.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SeerrExtras {
    pub ratings: Load<seerr::Ratings>,
    pub recommended: Load<Vec<seerr::Title>>,
    pub similar: Load<Vec<seerr::Title>>,
    /// Films of a collection only.
    pub collection: Load<seerr::Collection>,
}

/// Discovery and requests. Its failures stay in here: nothing of it says anything about Jellyfin.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Seerr {
    pub config: Option<SeerrInfo>,
    /// "Test and save".
    pub test: Load<seerr::Connected>,
    /// In the order of `seerr::Row::ALL`.
    pub rows: [Load<Vec<seerr::Title>>; 3],
    /// Of the titles that were opened.
    pub details: HashMap<(seerr::Kind, i64), Load<seerr::Details>>,
    /// Beside [`Self::details`].
    pub extras: HashMap<(seerr::Kind, i64), SeerrExtras>,
    /// Requests on their way.
    pub busy: HashSet<(seerr::Kind, i64)>,
    pub(crate) setup: u64,
}

impl Seerr {
    pub fn row(&self, row: seerr::Row) -> &Load<Vec<seerr::Title>> {
        &self.rows[row as usize]
    }

    /// A title as some row, of the home page or of a title's page, has it, to show while its
    /// details load.
    pub fn title(&self, kind: seerr::Kind, id: i64) -> Option<&seerr::Title> {
        let home = self.rows.iter().filter_map(|r| r.value.as_ref());
        let pages = self.extras.values().flat_map(|x| {
            [
                x.recommended.value.as_ref(),
                x.similar.value.as_ref(),
                x.collection.value.as_ref().map(|c| &c.parts),
            ]
        });
        home.chain(pages.flatten())
            .flatten()
            .find(|t| (t.kind, t.id) == (kind, id))
    }
}

// ---- updates of the app itself ---------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq)]
pub enum UpdateStage {
    #[default]
    Idle,
    /// Also while the finished file is being checked.
    Downloading {
        done: u64,
    },
    /// Downloaded and checked, waiting for the user.
    Ready,
    /// Android wants the user to allow this app to install apps.
    NeedsPermission,
    /// Handed to Android, which usually asks the user.
    Installing,
    Failed(AppError),
}

/// Survives the process, which ends with every update, and on some Android versions also when the
/// user allows the app to install apps.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedUpdate {
    /// Newest release known, if it is newer than what was installed then.
    pub offer: Option<Release>,
    /// Unix ms.
    pub checked_at: Option<i64>,
    /// Not before this do we ask GitHub without being told to.
    pub next_check: i64,
    /// "Later": when to bring it up again.
    pub remind_at: i64,
    pub skipped: Option<String>,
    /// The user chose "Update" and it has not happened yet.
    pub wanted: bool,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AppUpdate {
    /// `None`: this build says nothing about updates.
    pub installed: Option<Package>,
    pub unavailable: Option<Unavailable>,
    pub check: Load<()>,
    pub stage: UpdateStage,
    /// Show the offer, or how it is going, on every screen.
    pub prompt: bool,
    pub saved: SavedUpdate,
    /// The user asked for the running check.
    pub(crate) by_hand: bool,
    /// Go on from the download to the installation without another tap.
    pub(crate) straight_on: bool,
    pub(crate) generation: u64,
}

impl AppUpdate {
    pub fn offer(&self) -> Option<&Release> {
        self.saved.offer.as_ref()
    }

    /// Working on it, so the offer must not change.
    pub(crate) fn is_busy(&self) -> bool {
        !matches!(self.stage, UpdateStage::Idle | UpdateStage::Failed(_))
    }
}

// ---- the whole ------------------------------------------------------------------------------------

/// Kept as one JSON value, so new fields need no database migration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub download_connections: usize,
    pub parallel_downloads: usize,
    /// Tinted panels instead of refracting glass.
    pub reduce_glass: bool,
    /// Frame rate and speed of the last flick, over every page.
    pub show_stats: bool,
    /// 4K, HDR and Dolby Vision on posters.
    pub quality_labels: bool,
    /// Black behind everything, no wallpaper.
    pub oled_black: bool,
    /// Last choices in the request sheets.
    pub add_movie: Option<arr::AddMovieOptions>,
    pub add_series: Option<arr::AddSeriesOptions>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            download_connections: 4,
            parallel_downloads: 1,
            reduce_glass: false,
            show_stats: false,
            quality_labels: true,
            oled_black: false,
            add_movie: None,
            add_series: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Info,
    Error,
}

/// A short message to show briefly. Send `Msg::DismissNotice` when it has gone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub id: u64,
    pub level: Level,
    pub text: String,
}

#[derive(Debug, Default)]
pub struct State {
    /// False until saved data was read: draw an empty background, not the login screen.
    pub ready: bool,
    pub account: Option<Account>,
    pub login: Login,
    pub connection: Connection,
    pub visible: bool,
    pub nav: Nav,
    pub pages: HashMap<PageKey, Load<PageData>>,
    pub sorts: HashMap<String, Sort>,
    /// The season shown on each series page.
    pub seasons: HashMap<String, String>,
    pub search: Search,
    pub downloads: Downloads,
    pub playing: Option<Playing>,
    pub preparing: Option<Preparing>,
    pub requests: Requests,
    pub qbit: Qbit,
    pub seerr: Seerr,
    pub app_update: AppUpdate,
    pub settings: Settings,
    pub notices: Vec<Notice>,
    /// Watch state the server does not know yet, by item id. Laid over every page.
    pub pending: HashMap<String, Progress>,

    pub(crate) syncing: Option<u64>,
    pub(crate) sync_again: bool,
    /// Playbacks that ended and wait for the server to accept the Stopped report.
    pub(crate) stopping: HashMap<String, Playing>,
    /// Playbacks a process kill cut short, until a restored player claims them or time runs out.
    pub(crate) interrupted: Vec<PlaybackSession>,
    /// A restored player asked for its playback before the saved data was read.
    pub(crate) restore_wanted: Option<String>,
    pub(crate) generation: u64,
}

impl State {
    pub(crate) fn next(&mut self) -> u64 {
        self.generation += 1;
        self.generation
    }

    pub(crate) fn notify(&mut self, level: Level, text: impl Into<String>) {
        let (id, text) = (self.next(), text.into());
        // The same failure from several requests is one message.
        self.notices.retain(|n| n.text != text);
        self.notices.push(Notice { id, level, text });
        if self.notices.len() > 4 {
            self.notices.remove(0);
        }
    }

    pub fn page(&self, key: &PageKey) -> Option<&Load<PageData>> {
        self.pages.get(key)
    }

    pub fn home(&self) -> Option<&Home> {
        match self.pages.get(&PageKey::Home)?.value.as_ref()? {
            PageData::Home(h) => Some(h),
            _ => None,
        }
    }

    pub fn page_key(&self, route: &Route) -> PageKey {
        match route {
            Route::Library { id, collection } => PageKey::Library {
                id: id.clone(),
                collection: *collection,
                sort: self.sorts.get(id).copied().unwrap_or_default(),
            },
            Route::Item { id } => PageKey::Item { id: id.clone() },
            Route::Season {
                series_id,
                season_id,
            } => PageKey::Season {
                series_id: series_id.clone(),
                season_id: season_id.clone(),
            },
        }
    }

    /// The page on screen, if the current screen is one.
    pub fn current_page(&self) -> Option<PageKey> {
        match self.nav.top() {
            Some(route) => Some(self.page_key(route)),
            None => (self.nav.tab == Tab::Home).then_some(PageKey::Home),
        }
    }

    /// The episode list shown below a series, if the current screen is one.
    pub fn season_page(&self) -> Option<PageKey> {
        match self.nav.top()? {
            Route::Item { id } => Some(PageKey::Season {
                series_id: id.clone(),
                season_id: self.seasons.get(id)?.clone(),
            }),
            _ => None,
        }
    }

    /// Best known copy of an item: any loaded page, then the downloads.
    pub fn item(&self, id: &str) -> Option<&Item> {
        let detail = self
            .pages
            .get(&PageKey::Item { id: id.to_owned() })
            .and_then(|p| p.value.as_ref());
        detail
            .into_iter()
            .chain(self.pages.values().filter_map(|p| p.value.as_ref()))
            .flat_map(PageData::items)
            .chain(self.search.results.value.iter().flatten())
            .chain(self.downloads.items.values().map(|o| &o.item))
            .find(|i| i.id == id)
    }

    /// Job id of a complete download of this item.
    pub fn local_copy(&self, item_id: &str) -> Option<&str> {
        self.downloads
            .job_for(item_id)
            .filter(|j| j.status == Status::Completed && j.media_path.is_some())
            .map(|j| j.id.as_str())
    }

    /// Whose watch progress we record. Survives an expired session, so offline plays are kept.
    pub(crate) fn identity(&self) -> Option<&Account> {
        self.account.as_ref().or(self.login.expired.as_ref())
    }

    /// Lay unsynced progress over freshly loaded items.
    pub(crate) fn overlay_pending(&self, f: impl FnOnce(&mut dyn FnMut(&mut Item))) {
        f(&mut |i| {
            if let Some(p) = self.pending.get(&i.id) {
                set_progress(i, p.position_ticks, p.played);
            }
        });
    }
}

pub(crate) fn set_progress(i: &mut Item, position_ticks: i64, played: Option<bool>) {
    let u = &mut i.user_data;
    u.playback_position_ticks = position_ticks;
    u.played_percentage = i
        .run_time_ticks
        .filter(|t| *t > 0 && position_ticks > 0)
        .map(|t| (position_ticks as f64 * 100.0 / t as f64) as f32);
    if let Some(p) = played {
        u.played = p;
    }
}

/// Marking these watched means their episodes or films, which only the server can do.
pub fn is_container(i: &Item) -> bool {
    matches!(
        i.kind(),
        Kind::Series | Kind::Season | Kind::BoxSet | Kind::Library
    )
}

pub(crate) fn duration_ms(i: &Item) -> Option<i64> {
    i.run_time_ticks
        .filter(|t| *t > 0)
        .map(|t| t / TICKS_PER_MS)
}

pub(crate) fn is_offline(e: &AppError) -> bool {
    e.kind == ErrorKind::Offline
}

#[cfg(test)]
mod settings_tests {
    use super::Settings;

    #[test]
    fn settings_saved_before_labels_and_black_get_the_defaults() {
        let old: Settings = serde_json::from_str(r#"{"reduce_glass":true}"#).unwrap();
        assert!(old.reduce_glass && old.quality_labels && !old.oled_black);
        let chosen = Settings { quality_labels: false, oled_black: true, ..Settings::default() };
        assert_eq!(serde_json::from_str::<Settings>(&serde_json::to_string(&chosen).unwrap()).unwrap(), chosen);
    }
}
