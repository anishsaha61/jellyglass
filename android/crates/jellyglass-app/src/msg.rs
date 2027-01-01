//! What can happen ([`Msg`]) and what should be done about it ([`Effect`]). Both are plain data.

use crate::{
    error::AppError,
    nav::{Nav, Overlay, Route, Tab},
    state::*,
};
use jellyglass_arr as arr;
use jellyglass_core::{
    models::{ImageRef, Item},
    playback::{Conversion, PlayerState, Report},
};
use jellyglass_downloads::{Event, RecoveryIssue, Snapshot};
use jellyglass_qbit as qbit;
use jellyglass_seerr as seerr;
use jellyglass_store::{PlaybackSession, Progress};
use jellyglass_updates::{Package, Release};
use std::fmt;

/// A password or API key on its way to a worker. Never printed.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(pub String);

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Timer {
    Search,
    Lookup,
    QueuePoll,
    TorrentPoll,
    /// No player came back for the playbacks an earlier process left behind.
    DiscardInterrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlayFrom {
    Resume,
    Start,
    At(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlayerFailure {
    /// The phone cannot decode the audio or video.
    Decoder,
    Network,
    Other,
}

/// Jellyfin stream indexes chosen by the user. `None`: the server's default.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Tracks {
    pub audio: Option<i32>,
    pub subtitle: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PlayerEvent {
    Started,
    /// Every 10 s, and on pause, resume, seek and track change.
    Progress,
    Stopped,
    /// The user chose a track that a converted stream does not contain; the state names it. The
    /// player is closed and reopened at the same place.
    SwitchTrack,
    Failed(PlayerFailure),
}

/// Everything read from the phone at startup.
#[derive(Debug, Default)]
pub struct LocalData {
    pub account: Option<Account>,
    /// Known from an earlier sign-in that cannot be used right now. Prefills the sign-in form.
    pub expired: Option<Account>,
    pub settings: Settings,
    pub nav: Nav,
    pub outbox: Vec<Progress>,
    pub playbacks: Vec<PlaybackSession>,
    pub jobs: Vec<Snapshot>,
    pub issues: Vec<RecoveryIssue>,
    pub radarr: Option<ArrInfo>,
    pub sonarr: Option<ArrInfo>,
    pub qbit: Option<QbitInfo>,
    pub seerr: Option<SeerrInfo>,
    /// `None`: this build says nothing about updates.
    pub installed: Option<Package>,
    pub app_update: SavedUpdate,
    /// The database had to be replaced by an empty one.
    pub database_reset: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Prepared {
    Ready {
        session: PlaybackSession,
        duration_ms: Option<i64>,
    },
    NeedsVideoConversion,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DownloadCmd {
    Pause(String),
    Resume(String),
    /// Throws the saved data away and begins again.
    Restart(String),
    Delete(String),
    PauseAll,
    ResumeAll,
    /// Sent by `update` itself; the UI has no use for the ones below.
    Enable(bool),
    NetworkAvailable,
    Refresh,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ArrAction {
    AddMovie(Box<arr::Movie>, arr::AddMovieOptions),
    AddSeries(Box<arr::Series>, arr::AddSeriesOptions),
    Command(arr::Command),
    Grab(Box<arr::Release>),
    RemoveFromQueue {
        id: i64,
        remove_from_client: bool,
        blocklist: bool,
    },
    SetMonitored {
        media: Media,
        monitored: bool,
    },
    SetSeasonMonitored {
        series: Box<arr::Series>,
        season: i64,
        monitored: bool,
    },
    Delete {
        id: i64,
        delete_files: bool,
    },
}

impl ArrAction {
    /// Names the button this action belongs to, for `Requests::sent` and `Requests::busy`.
    pub fn key(&self, service: arr::Service) -> String {
        let s = service.label();
        match self {
            Self::AddMovie(m, _) => format!("{s} add {:?} {}", m.tmdb_id, m.title),
            Self::AddSeries(m, _) => format!("{s} add {:?} {}", m.tvdb_id, m.title),
            Self::Command(c) => format!("{s} {c:?}"),
            Self::Grab(r) => format!("{s} grab {} {}", r.indexer_id, r.guid),
            Self::RemoveFromQueue { id, .. } => format!("{s} queue {id}"),
            Self::SetMonitored { media, .. } => format!("{s} monitor {:?}", media.id()),
            Self::SetSeasonMonitored { series, season, .. } => {
                format!("{s} monitor {:?} season {season}", series.id)
            }
            Self::Delete { id, .. } => format!("{s} delete {id}"),
        }
    }

    /// Asking twice would do it twice, so the button stays off after success.
    pub(crate) fn once(&self) -> bool {
        matches!(
            self,
            Self::AddMovie(..) | Self::AddSeries(..) | Self::Command(_) | Self::Grab(_)
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ArrQuery {
    Queue,
    Missing,
    Calendar,
    Lookup(String),
    Choices,
    Releases(arr::ReleaseTarget),
    /// The Radarr/Sonarr entry of a Jellyfin item.
    Managed {
        item_id: String,
    },
    Episodes {
        series_id: i64,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum ArrData {
    Queue(arr::Queue),
    Missing(arr::Missing),
    Calendar(Vec<arr::CalendarEntry>),
    Lookup(Vec<Media>),
    Choices(AddChoices),
    Releases(Vec<arr::Release>),
    Managed(Option<Media>),
    Episodes(Vec<arr::Episode>),
}

/// What the user can say about a new version of the app. Those with a time are Unix ms.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateCmd {
    /// "Check for updates".
    Check,
    /// Download and install, or try that again.
    Start,
    /// Remind me tomorrow.
    Later(i64),
    /// Never mention this version again.
    Skip,
    /// Stop the download or the installation.
    Cancel,
    /// Go on without the panel in the way.
    Hide,
    Install,
    OpenPermission,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Checked {
    /// It is not time yet.
    NotDue,
    /// `None`: nothing newer.
    Asked(Option<Release>),
}

/// How installing went. If it succeeds, Android ends the process.
#[derive(Debug, Clone, PartialEq)]
pub enum InstallResult {
    NeedsPermission,
    /// The user said no, or was not there to be asked.
    Declined,
    Failed(AppError),
}

/// One of the things a title's page of Seerr asks for besides the title.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeerrPart {
    Ratings,
    Recommended,
    Similar,
    /// By its number.
    Collection(i64),
}

/// Its answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeerrExtra {
    Ratings(seerr::Ratings),
    Titles(Vec<seerr::Title>),
    Collection(seerr::Collection),
}

/// Fields named `at` are Unix milliseconds: `update` has no clock.
#[derive(Debug)]
pub enum Msg {
    // ---- from the UI
    Connect {
        address: String,
    },
    Login {
        user: String,
        password: Secret,
    },
    /// Back to the address field.
    ChangeServer,
    SignOut {
        delete_downloads: bool,
    },
    SelectTab(Tab),
    Open(Route),
    Show(Overlay),
    Back,
    CloseOverlay,
    /// Pull to refresh, or "Try again".
    Refresh,
    LoadMore,
    SetSort {
        library: String,
        sort: Sort,
    },
    /// Show another season on a series page.
    SelectSeason {
        series_id: String,
        season_id: String,
    },
    SearchInput(String),
    Play {
        item_id: String,
        from: PlayFrom,
    },
    AllowVideoConversion,
    SetWatched {
        item_id: String,
        watched: bool,
        at: i64,
    },
    AddDownload {
        item_id: String,
    },
    Download(DownloadCmd),
    SetSettings(Settings),
    DismissNotice(u64),
    OpenSection(Section),
    LookupInput(String),
    /// Test and save. An existing setup stays if the test fails.
    SaveArr {
        service: arr::Service,
        url: String,
        api_key: Secret,
    },
    ForgetArr(arr::Service),
    LoadChoices(arr::Service),
    LoadManaged {
        item_id: String,
    },
    LoadEpisodes {
        series_id: i64,
    },
    /// Opens the interactive search sheet and starts the search.
    FindReleases {
        target: arr::ReleaseTarget,
        title: String,
    },
    Arr(arr::Service, ArrAction),
    /// "Open in Jellyfin" for something Radarr or Sonarr already has.
    FindInJellyfin {
        service: arr::Service,
        title: String,
        year: Option<i64>,
    },
    /// Test and save. An existing setup stays if the test fails.
    SaveQbit {
        url: String,
        username: String,
        password: Secret,
    },
    ForgetQbit,
    Torrent(qbit::Action),
    /// Test and save. An existing setup stays if the test fails.
    SaveSeerr {
        url: String,
        api_key: Secret,
    },
    ForgetSeerr,
    /// Load a title of Seerr again, after it could not be.
    LoadSeerr {
        kind: seerr::Kind,
        id: i64,
    },
    RequestSeerr {
        kind: seerr::Kind,
        id: i64,
        seasons: seerr::Seasons,
    },
    AppUpdate(UpdateCmd),

    // ---- from the platform
    /// First message of the process.
    Started,
    Shown,
    Hidden,
    /// A network appeared or changed.
    NetworkAvailable,
    Player {
        session_id: String,
        event: PlayerEvent,
        state: PlayerState,
        at: i64,
    },
    /// Android recreated the player after our process was killed.
    PlayerRestored {
        session_id: String,
    },
    DownloadServiceStarted,
    DownloadServiceStopped(ServiceStop),
    AppInstall(InstallResult),

    // ---- answers to effects
    Local(Box<LocalData>),
    Discovered {
        generation: u64,
        result: Result<ServerFound, AppError>,
    },
    LoggedIn {
        generation: u64,
        result: Result<Account, AppError>,
    },
    Outbox(Vec<Progress>),
    PageCached {
        key: PageKey,
        page: Option<(PageData, i64)>,
    },
    PageLoaded {
        generation: u64,
        key: PageKey,
        result: Result<PageData, AppError>,
        at: i64,
    },
    MoreLoaded {
        generation: u64,
        key: PageKey,
        result: Result<Library, AppError>,
    },
    SearchDone {
        generation: u64,
        result: Result<Vec<Item>, AppError>,
        at: i64,
    },
    PlayedSet {
        item_id: String,
        result: Result<(), AppError>,
    },
    ProgressSaved(Result<(), AppError>),
    Synced {
        generation: u64,
        settled: Vec<(String, i64)>,
        result: Result<(), AppError>,
    },
    Prepared {
        generation: u64,
        result: Result<Prepared, AppError>,
    },
    StopReported {
        session_id: String,
        result: Result<(), AppError>,
    },
    PlayerLaunched {
        session_id: String,
        result: Result<(), AppError>,
    },
    DownloadAdded {
        item_id: String,
        result: Result<(), AppError>,
    },
    DownloadEvent(Event),
    /// The engine's own list: the truth, unlike events.
    Jobs {
        jobs: Vec<Snapshot>,
        issues: Vec<RecoveryIssue>,
        idle: bool,
    },
    DownloadFailed(AppError),
    ArrSaved {
        generation: u64,
        service: arr::Service,
        result: Result<(arr::ConnectionTest, ArrInfo), AppError>,
        at: i64,
    },
    ArrLoaded {
        generation: u64,
        service: arr::Service,
        query: ArrQuery,
        result: Result<ArrData, AppError>,
        at: i64,
    },
    /// The message is already worded for the user.
    ArrDone {
        service: arr::Service,
        action: ArrAction,
        result: Result<(), AppError>,
    },
    FoundInJellyfin(Result<Option<String>, AppError>),
    QbitSaved {
        generation: u64,
        result: Result<(qbit::Server, QbitInfo), AppError>,
        at: i64,
    },
    TorrentsSynced {
        generation: u64,
        result: Result<Box<qbit::Delta>, AppError>,
        at: i64,
    },
    TorrentLoaded {
        generation: u64,
        hash: String,
        result: Result<qbit::Details, AppError>,
        at: i64,
    },
    TorrentDone {
        generation: u64,
        action: qbit::Action,
        result: Result<(), AppError>,
    },
    SeerrSaved {
        generation: u64,
        result: Result<(seerr::Connected, SeerrInfo), AppError>,
        at: i64,
    },
    SeerrRow {
        generation: u64,
        row: seerr::Row,
        result: Result<Vec<seerr::Title>, AppError>,
        at: i64,
    },
    SeerrExtra {
        generation: u64,
        kind: seerr::Kind,
        id: i64,
        part: SeerrPart,
        result: Result<SeerrExtra, AppError>,
        at: i64,
    },
    SeerrLoaded {
        generation: u64,
        kind: seerr::Kind,
        id: i64,
        result: Result<Box<seerr::Details>, AppError>,
        at: i64,
    },
    SeerrRequested {
        setup: u64,
        kind: seerr::Kind,
        id: i64,
        result: Result<seerr::Requested, AppError>,
    },
    AppUpdateChecked {
        generation: u64,
        result: Result<Checked, AppError>,
        /// GitHub said when to ask again.
        retry_at: Option<i64>,
        at: i64,
    },
    AppUpdateProgress {
        generation: u64,
        done: u64,
    },
    AppUpdateDownloaded {
        generation: u64,
        result: Result<(), AppError>,
    },
    Timer {
        timer: Timer,
        generation: u64,
    },
    Failed(AppError),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    LoadLocal,
    Discover {
        generation: u64,
        address: String,
    },
    Login {
        generation: u64,
        server: ServerFound,
        user: String,
        password: Secret,
    },
    /// `forget`: the user signed out, so cached pages go too. Otherwise the token expired.
    SignOut {
        account: Account,
        forget: bool,
    },
    LoadOutbox,

    ReadPage(PageKey),
    FetchPage {
        generation: u64,
        key: PageKey,
        limit: usize,
    },
    FetchMore {
        generation: u64,
        key: PageKey,
        start: usize,
    },
    Search {
        generation: u64,
        term: String,
    },
    /// Containers only; single items go through `SaveProgress`.
    SetPlayed {
        item_id: String,
        played: bool,
    },

    SaveProgress(Progress),
    SyncOutbox {
        generation: u64,
    },

    /// `local`: job id of a finished download to play instead of asking the server.
    Prepare {
        generation: u64,
        item_id: String,
        /// `item_id` is a series whose page was never opened: play its next episode.
        series: bool,
        start_ms: Option<i64>,
        conversion: Conversion,
        tracks: Tracks,
        local: Option<String>,
        session_id: Option<String>,
    },
    /// Save the session, then open the player (or tell the waiting one that it can go on).
    StartPlayer {
        session: PlaybackSession,
        already_open: bool,
    },
    ClosePlayer {
        session_id: String,
    },
    SavePlayback(PlaybackSession),
    Report {
        session_id: String,
        report: Report,
        state: PlayerState,
    },
    /// Forget the session and queue its progress, in one transaction.
    FinishPlayback {
        session_id: String,
        progress: Option<Progress>,
    },

    AddDownload {
        item_id: String,
    },
    Download(DownloadCmd),
    /// Keep exactly these pictures on the phone, for downloads without a server.
    SyncArtwork(Vec<ImageRef>),
    SetDownloadLimits {
        connections: usize,
        parallel: usize,
    },
    DownloadService(bool),

    SaveNav(Nav),
    SaveSettings(Settings),

    SaveArr {
        generation: u64,
        service: arr::Service,
        url: String,
        api_key: Secret,
    },
    ForgetArr(arr::Service),
    ArrFetch {
        generation: u64,
        service: arr::Service,
        query: ArrQuery,
    },
    ArrAct {
        service: arr::Service,
        action: ArrAction,
    },
    FindInJellyfin {
        service: arr::Service,
        title: String,
        year: Option<i64>,
    },

    SaveQbit {
        generation: u64,
        url: String,
        username: String,
        password: Secret,
    },
    ForgetQbit,
    /// `rid`: of the last answer that was applied.
    SyncTorrents {
        generation: u64,
        rid: i64,
    },
    LoadTorrent {
        generation: u64,
        hash: String,
    },
    TorrentAct {
        generation: u64,
        action: qbit::Action,
    },

    SaveSeerr {
        generation: u64,
        url: String,
        api_key: Secret,
    },
    ForgetSeerr,
    SeerrRow {
        generation: u64,
        row: seerr::Row,
    },
    SeerrExtra {
        generation: u64,
        kind: seerr::Kind,
        id: i64,
        part: SeerrPart,
    },
    SeerrTitle {
        generation: u64,
        kind: seerr::Kind,
        id: i64,
    },
    /// `setup`: tells answers to requests of an earlier setup.
    SeerrRequest {
        setup: u64,
        kind: seerr::Kind,
        id: i64,
        seasons: seerr::Seasons,
    },

    /// Skipped before `not_before` (Unix ms).
    CheckAppUpdate {
        generation: u64,
        not_before: i64,
    },
    /// Delete downloaded APKs, except of this release.
    CleanAppUpdates(Option<Release>),
    /// Replaces a running one.
    DownloadAppUpdate {
        generation: u64,
        release: Release,
    },
    CancelAppUpdate,
    InstallAppUpdate,
    AskInstallPermission,
    SaveAppUpdate(SavedUpdate),

    StartTimer {
        timer: Timer,
        generation: u64,
        after_ms: u64,
    },
    MoveToBack,
}
