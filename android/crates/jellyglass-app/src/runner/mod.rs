//! Carries out [`Effect`]s. The only code that knows both messages and the outside world.

mod app_update;
mod arr;
mod jellyfin;
mod lanes;
mod media;
mod qbit;
mod seerr;

use crate::{
    app::{lock, Inbox, Platform, Ports},
    codec,
    error::{AppError, ErrorKind},
    msg::*,
    nav::Nav,
    state::*,
};
use jellyglass_arr::{ArrClient, ArrConfig, Service};
use jellyglass_core::{
    playback::{self, Decoders, PlayOptions, PlayRequest, Playback, PlayerState, Report},
    images::Artwork,
    models::ImageRef,
    redact,
    session::{SecretStore, Session, JELLYFIN, RADARR, SONARR},
    Client,
};
use jellyglass_downloads::{DownloadEngine, ServerConfig};
use jellyglass_store::{PlaybackSession, Store};
use lanes::{Lane, Timers};
use serde::{Deserialize, Serialize};
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const NAV: &str = "nav";
const SETTINGS: &str = "settings";
const PAGES_ON_DISK: u32 = 300;
/// Playbacks whose request the player may still ask for.
const PLAYBACKS_KEPT: usize = 4;

/// Unix ms.
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// The signed-in user as stored in the Keystore-encrypted file. Core's `Session` plus the server id.
#[derive(Serialize, Deserialize)]
struct SavedAccount {
    server_id: String,
    #[serde(flatten)]
    session: Session,
}

#[derive(Clone)]
struct Signed {
    client: Client,
    account: Account,
}

#[derive(Serialize, Deserialize)]
struct SavedArr {
    url: String,
    api_key: String,
}

struct Active {
    id: String,
    /// For the player. Contains the token.
    request: String,
    /// Streams only: where and how to report.
    reports: Option<(Client, Playback)>,
}

pub(crate) struct Runner {
    inbox: Arc<Inbox>,
    platform: Arc<dyn Platform>,
    secrets: Arc<dyn SecretStore>,
    engine: Option<Arc<DownloadEngine>>,
    artwork: Arc<Artwork>,
    /// The newest `SyncArtwork`; older ones give up.
    artwork_round: AtomicUsize,
    artwork_busy: Mutex<()>,
    decoders: Decoders,
    database_reset: bool,
    signed_out: Client,
    signed: Mutex<Option<Signed>>,
    arr: Mutex<[Option<ArrClient>; 2]>,
    qbit: Mutex<Option<jellyglass_qbit::Client>>,
    seerr: Mutex<Option<jellyglass_seerr::Client>>,
    active: Mutex<Vec<Active>>,
    ids: AtomicUsize,
    updater: Option<app_update::Updater>,
    reports_waiting: AtomicUsize,

    api: Lane<()>,
    /// Release searches and grabs take up to 90 s and must not starve browsing.
    slow: Lane<()>,
    /// One thread each, because order matters.
    report: Lane<()>,
    downloads: Lane<()>,
    /// Asks the server first, so it must not hold up a tap on "Pause".
    adding: Lane<()>,
    /// One thread: answers of `sync` build on each other, and a slow server must not pile up requests.
    torrents: Lane<()>,
    /// Its own, so that a Seerr that hangs does not hold up Jellyfin.
    discovery: Lane<()>,
    /// Downloads of the app itself: one at a time.
    updates: Lane<()>,
    store: Lane<Store>,
    timers: Timers,
}

fn secret_name(s: Service) -> &'static str {
    match s {
        Service::Radarr => RADARR,
        Service::Sonarr => SONARR,
    }
}

fn arr_info(c: &ArrClient) -> ArrInfo {
    ArrInfo {
        url: c.config().url().to_owned(),
        encrypted: c.config().is_encrypted(),
    }
}

fn signed_out() -> AppError {
    jellyglass_core::Error::Unauthorized.into()
}

/// What to play of a series that is not open.
fn next_episode(s: &Signed, series: &str) -> Result<String, AppError> {
    let next = s.client.next_up(Some(series), 1)?.pop().map(|e| e.id);
    next.ok_or_else(|| {
        AppError::new(
            ErrorKind::NotFound,
            "Nothing left to watch here. Open it to choose an episode.",
            series,
        )
    })
}

impl Runner {
    pub fn new(p: Ports, inbox: Arc<Inbox>) -> Arc<Self> {
        if let Some(engine) = &p.engine {
            let (events, inbox) = (engine.subscribe(), inbox.clone());
            let pump = move || {
                events
                    .iter()
                    .for_each(|e| inbox.push(Msg::DownloadEvent(e)))
            };
            std::thread::Builder::new()
                .name("jg-events".into())
                .spawn(pump)
                .expect("spawn event thread");
        }
        let lane = |name, threads| Lane::new(name, vec![(); threads], inbox.clone());
        Arc::new(Self {
            api: lane("jg-api", 6),
            slow: lane("jg-slow", 2),
            report: lane("jg-report", 1),
            downloads: lane("jg-downloads", 1),
            adding: lane("jg-adding", 1),
            torrents: lane("jg-torrents", 1),
            updates: lane("jg-updates", 1),
            discovery: lane("jg-seerr", 3),
            updater: p.self_update.map(app_update::Updater::new),
            store: Lane::new("jg-store", vec![p.store], inbox.clone()),
            timers: Timers::new(inbox.clone()),
            signed_out: Client::new(p.device),
            platform: p.platform,
            secrets: p.secrets,
            engine: p.engine,
            artwork: p.artwork,
            artwork_round: AtomicUsize::new(0),
            artwork_busy: Mutex::default(),
            decoders: p.decoders,
            database_reset: p.database_reset,
            inbox,
            signed: Mutex::default(),
            arr: Mutex::default(),
            qbit: Mutex::default(),
            seerr: Mutex::default(),
            active: Mutex::default(),
            ids: AtomicUsize::new(0),
            reports_waiting: AtomicUsize::new(0),
        })
    }

    pub fn client(&self) -> Option<Client> {
        lock(&self.signed).as_ref().map(|s| s.client.clone())
    }

    pub fn arr(&self, s: Service) -> Option<ArrClient> {
        lock(&self.arr)[s as usize].clone()
    }

    pub fn play_request(&self, session_id: &str) -> Option<String> {
        lock(&self.active)
            .iter()
            .find(|a| a.id == session_id)
            .map(|a| a.request.clone())
    }

    /// Run `work` on the API pool with the current user, and send what it returns.
    fn with_client(
        self: &Arc<Self>,
        work: impl FnOnce(&Runner, Result<&Signed, AppError>) -> Msg + Send + 'static,
    ) {
        // Taken now, not when a worker is free: by then somebody else may be signed in.
        let (me, signed) = (self.clone(), lock(&self.signed).clone());
        self.api.run(move |_| {
            let msg = work(&me, signed.as_ref().ok_or_else(signed_out));
            me.inbox.push(msg);
        });
    }

    fn with_store(
        self: &Arc<Self>,
        work: impl FnOnce(&Runner, &mut Store) -> Option<Msg> + Send + 'static,
    ) {
        let me = self.clone();
        self.store.run(move |store| {
            if let Some(msg) = work(&me, store) {
                me.inbox.push(msg);
            }
        });
    }

    /// Never blocks on network or disk.
    pub fn run(self: &Arc<Self>, effect: Effect) {
        match effect {
            Effect::LoadLocal => {
                self.with_store(|me, store| Some(Msg::Local(Box::new(me.load(store)))))
            }
            Effect::Discover {
                generation,
                address,
            } => {
                let me = self.clone();
                self.api.run(move |_| {
                    let found = me.signed_out.discover(&address);
                    let result = found.map(|(url, i)| ServerFound {
                        id: i.id,
                        url,
                        name: i.server_name,
                        version: i.version,
                    });
                    me.inbox.push(Msg::Discovered {
                        generation,
                        result: result.map_err(Into::into),
                    });
                });
            }
            Effect::Login {
                generation,
                server,
                user,
                password,
            } => {
                let me = self.clone();
                self.api.run(move |_| {
                    let result = me.login(server, &user, &password.0).map_err(Into::into);
                    me.inbox.push(Msg::LoggedIn { generation, result });
                });
            }
            Effect::SignOut { account, forget } => self.sign_out(account, forget),
            Effect::LoadOutbox => {
                let account = lock(&self.signed).as_ref().map(|s| s.account.clone());
                self.with_store(move |_, store| {
                    let a = account?;
                    let rows = store
                        .outbox(&a.server_id, &a.user_id)
                        .inspect_err(|e| log::error!("outbox: {e}"))
                        .ok()?;
                    Some(Msg::Outbox(rows.into_iter().map(|r| r.progress).collect()))
                });
            }

            Effect::ReadPage(key) => {
                let account = lock(&self.signed).as_ref().map(|s| s.account.clone());
                self.with_store(move |_, store| {
                    let a = account?;
                    let cached = store
                        .page(&a.server_id, &a.user_id, &codec::page_key(&key))
                        .ok()
                        .flatten();
                    let page = cached
                        .and_then(|c| Some((codec::decode_page(&key, &c.json)?, c.fetched_at)));
                    Some(Msg::PageCached { key, page })
                });
            }
            Effect::FetchPage {
                generation,
                key,
                limit,
            } => self.with_client(move |me, signed| {
                let result = signed.and_then(|s| {
                    let page = jellyfin::page(&s.client, &key, limit)?;
                    let (a, name, json, at) = (
                        s.account.clone(),
                        codec::page_key(&key),
                        codec::encode_page(&page),
                        now(),
                    );
                    me.store.run(move |store| {
                        if let Err(e) = store.put_page(&a.server_id, &a.user_id, &name, &json, at) {
                            log::warn!("page not cached: {e}");
                        }
                    });
                    Ok(page)
                });
                Msg::PageLoaded {
                    generation,
                    key,
                    result,
                    at: now(),
                }
            }),
            Effect::FetchMore {
                generation,
                key,
                start,
            } => self.with_client(move |_, signed| {
                let result =
                    signed.and_then(|s| Ok(jellyfin::library(&s.client, &key, start, 60)?));
                Msg::MoreLoaded {
                    generation,
                    key,
                    result,
                }
            }),
            Effect::Search { generation, term } => self.with_client(move |_, signed| {
                let result = signed.and_then(|s| Ok(s.client.search(&term, 60)?));
                Msg::SearchDone {
                    generation,
                    result,
                    at: now(),
                }
            }),
            Effect::SetPlayed { item_id, played } => self.with_client(move |_, signed| {
                let result = signed.and_then(|s| Ok(s.client.set_played(&item_id, played)?));
                Msg::PlayedSet { item_id, result }
            }),

            Effect::SaveProgress(p) => self.with_store(move |_, store| {
                Some(Msg::ProgressSaved(
                    store.put_progress(&p).map(|_| ()).map_err(Into::into),
                ))
            }),
            Effect::SyncOutbox { generation } => self.with_client(move |me, signed| {
                let mut settled = Vec::new();
                let result = signed.and_then(|s| me.sync(s, &mut settled));
                Msg::Synced {
                    generation,
                    settled,
                    result,
                }
            }),

            Effect::Prepare {
                generation,
                item_id,
                series,
                start_ms,
                conversion,
                tracks,
                local,
                session_id,
            } => {
                let opts = PlayOptions {
                    start_ms,
                    conversion,
                    audio_index: tracks.audio,
                    subtitle_index: tracks.subtitle,
                };
                self.with_client(move |me, signed| {
                    let id = session_id.unwrap_or_else(|| {
                        format!("{:x}-{}", now(), me.ids.fetch_add(1, Ordering::Relaxed))
                    });
                    let result = match local {
                        Some(job) => me.prepare_local(id, &item_id, &job, opts),
                        None => signed.and_then(|s| match series {
                            true => me.prepare_stream(id, s, &next_episode(s, &item_id)?, opts),
                            false => me.prepare_stream(id, s, &item_id, opts),
                        }),
                    };
                    Msg::Prepared { generation, result }
                });
            }
            Effect::StartPlayer {
                session,
                already_open,
            } => self.with_store(move |me, store| {
                if let Err(e) = store.put_playback(&session) {
                    log::error!("playback session not saved: {e}"); // costs the resume after a kill, not the film
                }
                if already_open {
                    me.platform.player_ready(&session.id);
                    return None;
                }
                let e = me.platform.launch_player(&session.id).err()?;
                Some(Msg::PlayerLaunched {
                    session_id: session.id,
                    result: Err(AppError::platform(e)),
                })
            }),
            Effect::ClosePlayer { session_id } => self.platform.close_player(&session_id),
            Effect::SavePlayback(session) => self.with_store(move |_, store| {
                if let Err(e) = store.put_playback(&session) {
                    log::error!("playback position not saved: {e}");
                }
                None
            }),
            Effect::Report {
                session_id,
                report,
                state,
            } => self.report(session_id, report, state),
            Effect::FinishPlayback {
                session_id,
                progress,
            } => self.with_store(move |me, store| {
                let result = store.finish_playback(&session_id, progress.as_ref());
                lock(&me.active).retain(|a| a.id != session_id);
                match result {
                    Ok(()) => progress.map(|_| Msg::ProgressSaved(Ok(()))),
                    Err(e) => Some(Msg::ProgressSaved(Err(e.into()))),
                }
            }),

            Effect::AddDownload { item_id } => {
                let (me, signed) = (self.clone(), lock(&self.signed).clone());
                self.adding.run(move |_| {
                    let result = signed
                        .ok_or_else(signed_out)
                        .and_then(|s| me.add_download(&s, &item_id));
                    me.inbox.push(Msg::DownloadAdded { item_id, result });
                });
            }
            Effect::Download(cmd) => {
                let me = self.clone();
                self.downloads.run(move |_| me.download(cmd));
            }
            Effect::SyncArtwork(wanted) => {
                let round = self.artwork_round.fetch_add(1, Ordering::SeqCst) + 1;
                let (me, client) = (self.clone(), self.client());
                self.api
                    .run(move |_| me.sync_artwork(round, &wanted, client));
            }
            Effect::SetDownloadLimits {
                connections,
                parallel,
            } => {
                if let Some(e) = &self.engine {
                    e.set_limits(connections, parallel);
                }
            }
            Effect::DownloadService(true) => {
                if let Err(e) = self.platform.start_download_service() {
                    log::warn!("download service: {e}");
                    self.inbox
                        .push(Msg::DownloadServiceStopped(ServiceStop::Refused));
                }
            }
            Effect::DownloadService(false) => self.platform.stop_download_service(),

            Effect::SaveNav(nav) => self.save_setting(NAV, &nav),
            Effect::SaveSettings(settings) => {
                // Before any page is asked for again.
                self.signed_out.set_quality_labels(settings.quality_labels);
                self.save_setting(SETTINGS, &settings);
            }

            Effect::SaveArr {
                generation,
                service,
                url,
                api_key,
            } => {
                let me = self.clone();
                self.api.run(move |_| {
                    let result = me.save_arr(service, &url, &api_key.0);
                    me.inbox.push(Msg::ArrSaved {
                        generation,
                        service,
                        result,
                        at: now(),
                    });
                });
            }
            Effect::ForgetArr(service) => {
                lock(&self.arr)[service as usize] = None;
                self.with_store(move |me, _| {
                    me.secrets.clear(secret_name(service));
                    None
                });
            }
            Effect::ArrFetch {
                generation,
                service,
                query,
            } => {
                let lane = if matches!(query, ArrQuery::Releases(_)) {
                    &self.slow
                } else {
                    &self.api
                };
                let (me, client, signed) =
                    (self.clone(), self.arr(service), lock(&self.signed).clone());
                lane.run(move |_| {
                    let ids = |id: &str| {
                        Ok(jellyfin::provider_ids(
                            &signed.ok_or_else(signed_out)?.client,
                            id,
                        )?)
                    };
                    let result = client
                        .ok_or_else(|| not_set_up(service))
                        .and_then(|c| arr::fetch(&c, &query, ids));
                    me.inbox.push(Msg::ArrLoaded {
                        generation,
                        service,
                        query,
                        result,
                        at: now(),
                    });
                });
            }
            Effect::ArrAct { service, action } => {
                let lane = if matches!(action, ArrAction::Grab(_)) {
                    &self.slow
                } else {
                    &self.api
                };
                let (me, client) = (self.clone(), self.arr(service));
                lane.run(move |_| {
                    let result = client
                        .ok_or_else(|| not_set_up(service))
                        .and_then(|c| arr::act(&c, &action));
                    me.inbox.push(Msg::ArrDone {
                        service,
                        action,
                        result,
                    });
                });
            }
            Effect::FindInJellyfin {
                service,
                title,
                year,
            } => self.with_client(move |_, signed| {
                Msg::FoundInJellyfin(
                    signed.and_then(|s| Ok(jellyfin::find(&s.client, service, &title, year)?)),
                )
            }),

            Effect::SaveQbit {
                generation,
                url,
                username,
                password,
            } => self.save_qbit(generation, url, username, password),
            Effect::ForgetQbit => self.forget_qbit(),
            Effect::SyncTorrents { generation, rid } => self.with_qbit(move |c| {
                let result = c.and_then(|c| Ok(Box::new(c.sync(rid)?)));
                Msg::TorrentsSynced {
                    generation,
                    result,
                    at: now(),
                }
            }),
            Effect::LoadTorrent { generation, hash } => self.with_qbit(move |c| {
                let result = c.and_then(|c| Ok(c.details(&hash)?));
                Msg::TorrentLoaded {
                    generation,
                    hash,
                    result,
                    at: now(),
                }
            }),
            Effect::TorrentAct { generation, action } => self.with_qbit(move |c| {
                let result = c.and_then(|c| Ok(c.act(&action)?));
                Msg::TorrentDone {
                    generation,
                    action,
                    result,
                }
            }),

            effect @ (Effect::SaveSeerr { .. }
            | Effect::ForgetSeerr
            | Effect::SeerrRow { .. }
            | Effect::SeerrTitle { .. }
            | Effect::SeerrExtra { .. }
            | Effect::SeerrRequest { .. }) => self.run_seerr(effect),

            effect @ (Effect::CheckAppUpdate { .. }
            | Effect::CleanAppUpdates(_)
            | Effect::DownloadAppUpdate { .. }
            | Effect::CancelAppUpdate
            | Effect::InstallAppUpdate
            | Effect::AskInstallPermission) => self.app_update(effect),
            Effect::SaveAppUpdate(saved) => self.save_setting(app_update::APP_UPDATE, &saved),

            Effect::StartTimer {
                timer,
                generation,
                after_ms,
            } => self.timers.start(
                Duration::from_millis(after_ms),
                Msg::Timer { timer, generation },
            ),
            Effect::MoveToBack => self.platform.move_to_back(),
        }
    }

    // ---- startup, account -----------------------------------------------------------------------

    fn load(&self, store: &mut Store) -> LocalData {
        fn setting<T: Default + for<'a> Deserialize<'a>>(store: &Store, key: &str) -> T {
            // Unreadable (from another version) is the same as absent.
            store
                .setting(key)
                .ok()
                .flatten()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or_default()
        }
        let (saved, expired) = self.saved_account();
        let account = saved.map(|a| self.sign_in(a));
        for service in [Service::Radarr, Service::Sonarr] {
            let saved = self
                .secrets
                .load(secret_name(service))
                .and_then(|t| serde_json::from_str::<SavedArr>(&t).ok());
            if let Some(config) =
                saved.and_then(|s| ArrConfig::new(service, &s.url, &s.api_key).ok())
            {
                self.use_arr(service, config);
            }
        }
        if let Err(e) = store.trim_pages(PAGES_ON_DISK) {
            log::warn!("page cache not trimmed: {e}");
        }
        let outbox = account
            .as_ref()
            .and_then(|a| store.outbox(&a.server_id, &a.user_id).ok())
            .unwrap_or_default();
        let settings = setting::<Settings>(store, SETTINGS);
        self.signed_out.set_quality_labels(settings.quality_labels);
        LocalData {
            settings,
            nav: setting::<Nav>(store, NAV),
            outbox: outbox.into_iter().map(|r| r.progress).collect(),
            playbacks: store.playbacks().unwrap_or_default(),
            jobs: self
                .engine
                .as_ref()
                .map(|e| e.snapshots())
                .unwrap_or_default(),
            issues: self
                .engine
                .as_ref()
                .map(|e| e.recovery_issues())
                .unwrap_or_default(),
            radarr: self.arr(Service::Radarr).as_ref().map(arr_info),
            sonarr: self.arr(Service::Sonarr).as_ref().map(arr_info),
            qbit: self.load_qbit(),
            seerr: self.load_seerr(),
            installed: self.updater.as_ref().map(|u| u.installed()),
            app_update: setting::<SavedUpdate>(store, app_update::APP_UPDATE),
            database_reset: self.database_reset,
            account,
            expired,
        }
    }

    /// The saved sign-in. The first version of the app stored it without the server's id, which
    /// everything saved on the phone is filed under, so that is asked for once. If the server is
    /// away just then, the old entry stays for the next start and only prefills the form.
    fn saved_account(&self) -> (Option<SavedAccount>, Option<Account>) {
        let Some(text) = self.secrets.load(JELLYFIN) else {
            return (None, None);
        };
        if let Ok(saved) = serde_json::from_str::<SavedAccount>(&text) {
            return (Some(saved), None);
        }
        let Ok(session) = serde_json::from_str::<Session>(&text) else {
            return (None, None);
        };
        redact::register(&session.token);
        match self.signed_out.discover(&session.server_url) {
            Ok((_, info)) if !info.id.is_empty() => {
                let saved = SavedAccount {
                    server_id: info.id,
                    session,
                };
                self.save_account(&saved);
                (Some(saved), None)
            }
            other => {
                log::warn!("sign-in of an older version not usable yet: {:?}", other.err());
                let account = Account {
                    server_id: String::new(),
                    server_url: session.server_url,
                    server_name: session.server_name,
                    user_id: session.user_id,
                    user_name: session.user_name,
                };
                (None, Some(account))
            }
        }
    }

    /// If this fails the sign-in works until the process ends; then the user signs in again.
    fn save_account(&self, saved: &SavedAccount) {
        let text = serde_json::to_string(saved).map_err(|e| e.to_string());
        if let Err(e) = text.and_then(|t| self.secrets.save(JELLYFIN, &t)) {
            log::error!("session not saved: {e}");
        }
    }

    /// From here on every client uses this session.
    fn sign_in(&self, saved: SavedAccount) -> Account {
        let SavedAccount { server_id, session } = saved;
        redact::register(&session.token);
        let account = Account {
            server_id,
            server_url: session.server_url.clone(),
            server_name: session.server_name.clone(),
            user_id: session.user_id.clone(),
            user_name: session.user_name.clone(),
        };
        if let Some(e) = &self.engine {
            e.set_server(ServerConfig::new(
                &account.server_id,
                &session.server_url,
                &session.token,
            ));
        }
        *lock(&self.signed) = Some(Signed {
            client: self.signed_out.with_session(session),
            account: account.clone(),
        });
        account
    }

    fn login(
        &self,
        server: ServerFound,
        user: &str,
        password: &str,
    ) -> jellyglass_core::Result<Account> {
        let session = self
            .signed_out
            .login(&server.url, &server.name, user, password)?;
        redact::register(&session.token);
        let saved = SavedAccount {
            server_id: server.id,
            session,
        };
        self.save_account(&saved);
        Ok(self.sign_in(saved))
    }

    fn sign_out(self: &Arc<Self>, account: Account, forget: bool) {
        let old = lock(&self.signed).take();
        if let Some(e) = &self.engine {
            e.remove_server(&account.server_id);
        }
        self.with_store(move |me, store| {
            // Unless somebody signed in again in the meantime.
            if lock(&me.signed).is_none() {
                me.secrets.clear(JELLYFIN);
            }
            if forget {
                if let Err(e) = store.sign_out(&account.server_id, &account.user_id) {
                    log::error!("sign-out: {e}");
                }
            }
            None
        });
        if let Some(old) = old.filter(|_| forget) {
            self.api.run(move |_| {
                if let Err(e) = old.client.logout() {
                    log::warn!("the server was not told about the sign-out: {e}");
                }
            });
        }
    }

    fn save_setting(self: &Arc<Self>, key: &'static str, value: &impl Serialize) {
        let Ok(text) = serde_json::to_string(value) else {
            return;
        };
        self.with_store(move |_, store| {
            store
                .put_setting(key, &text)
                .err()
                .map(|e| Msg::Failed(e.into()))
        });
    }

    // ---- progress -------------------------------------------------------------------------------

    /// Stops at the first sign that no other row will do better. Other failures keep their row.
    fn sync(&self, s: &Signed, settled: &mut Vec<(String, i64)>) -> Result<(), AppError> {
        let (server, user) = (s.account.server_id.clone(), s.account.user_id.clone());
        let gone = || AppError::platform("store thread is gone");
        let rows = self
            .store
            .ask(move |store| store.outbox(&server, &user))
            .ok_or_else(gone)??;
        let mut sync = jellyfin::Sync {
            client: &s.client,
            thresholds: None,
        };
        for row in rows {
            let (id, p) = (row.id, row.progress);
            match sync.send(&p) {
                Ok(()) => {
                    self.store
                        .ask(move |store| store.outbox_delete(id))
                        .ok_or_else(gone)??;
                    settled.push((p.item_id, p.occurred_at));
                }
                Err(e)
                    if matches!(
                        e.kind,
                        ErrorKind::Offline | ErrorKind::SignedOut | ErrorKind::CertificateUntrusted
                    ) =>
                {
                    return Err(e)
                }
                Err(e) => {
                    log::warn!(
                        "progress not accepted (attempt {}): {}",
                        row.attempts + 1,
                        e.detail
                    );
                    self.store
                        .ask(move |store| store.outbox_failed(id))
                        .ok_or_else(gone)??;
                }
            }
        }
        Ok(())
    }

    // ---- playback -------------------------------------------------------------------------------

    fn activate(
        &self,
        id: &str,
        request: &PlayRequest,
        reports: Option<(Client, Playback)>,
    ) -> Result<(), AppError> {
        let mut json =
            serde_json::to_value(request).map_err(|e| AppError::platform(e.to_string()))?;
        json["v"] = 1.into();
        json["sessionId"] = id.into();
        let mut active = lock(&self.active);
        active.retain(|a| a.id != id);
        if active.len() >= PLAYBACKS_KEPT {
            active.remove(0);
        }
        active.push(Active {
            id: id.to_owned(),
            request: json.to_string(),
            reports,
        });
        Ok(())
    }

    fn prepare_local(
        &self,
        id: String,
        item_id: &str,
        job: &str,
        o: PlayOptions,
    ) -> Result<Prepared, AppError> {
        let gone = || {
            AppError::new(
                ErrorKind::NotFound,
                "The downloaded file can't be opened.",
                job,
            )
        };
        let job = self
            .engine
            .as_ref()
            .and_then(|e| e.snapshot(job))
            .ok_or_else(gone)?;
        let offline = codec::OfflineItem::decode(&job.metadata).ok_or_else(gone)?;
        let start_ms = o.start_ms.unwrap_or(0);
        let request =
            media::local_request(&offline, &job, start_ms, o.audio_index, o.subtitle_index)
                .ok_or_else(gone)?;
        self.activate(&id, &request, None)?;
        Ok(Prepared::Ready {
            duration_ms: duration_ms(&offline.item),
            session: session(
                id,
                item_id,
                offline.source_id,
                String::new(),
                true,
                &request,
            ),
        })
    }

    fn prepare_stream(
        &self,
        id: String,
        s: &Signed,
        item_id: &str,
        o: PlayOptions,
    ) -> Result<Prepared, AppError> {
        let ready = match playback::prepare(&s.client, &self.decoders, item_id, o)? {
            playback::Prepared::AskForVideoConversion => return Ok(Prepared::NeedsVideoConversion),
            playback::Prepared::Ready(r) => r,
        };
        let (playback, request) = *ready;
        let session = session(
            id,
            item_id,
            playback.media_source_id.clone(),
            playback.play_session_id.clone(),
            false,
            &request,
        );
        let duration_ms = duration_ms(&playback.item);
        self.activate(&session.id, &request, Some((s.client.clone(), playback)))?;
        Ok(Prepared::Ready {
            session,
            duration_ms,
        })
    }

    fn report(self: &Arc<Self>, session_id: String, report: Report, state: PlayerState) {
        // With a slow server, positions would pile up in front of the Stopped report.
        if report == Report::Progress && self.reports_waiting.load(Ordering::Relaxed) > 0 {
            return;
        }
        self.reports_waiting.fetch_add(1, Ordering::Relaxed);
        let me = self.clone();
        self.report.run(move |_| {
            me.reports_waiting.fetch_sub(1, Ordering::Relaxed);
            let target = lock(&me.active)
                .iter()
                .find(|a| a.id == session_id)
                .and_then(|a| a.reports.clone());
            let result = match target {
                Some((client, playback)) => {
                    playback::report(&client, &playback, report, state).map_err(AppError::from)
                }
                None => Err(AppError::platform("unknown playback")),
            };
            if let Err(e) = &result {
                log::warn!("{report:?} not reported: {}", e.detail);
            }
            if report == Report::Stop {
                me.inbox.push(Msg::StopReported { session_id, result });
            }
        });
    }

    // ---- downloads ------------------------------------------------------------------------------

    fn engine(&self) -> Result<&DownloadEngine, AppError> {
        self.engine.as_deref().ok_or_else(|| {
            AppError::new(
                ErrorKind::Platform,
                "Downloads are not available on this phone right now.",
                "no engine",
            )
        })
    }

    fn add_download(&self, s: &Signed, item_id: &str) -> Result<(), AppError> {
        let engine = self.engine()?;
        let item = s.client.item(item_id)?;
        let nothing =
            || AppError::new(ErrorKind::Unsupported, "This can't be downloaded.", item_id);
        let segments = s.client.segments(item_id);
        let spec = media::download_spec(&s.account.server_id, item, segments);
        engine.enqueue(spec.ok_or_else(nothing)?)?;
        Ok(())
    }

    fn sync_artwork(&self, round: usize, wanted: &[ImageRef], client: Option<Client>) {
        let _one_at_a_time = lock(&self.artwork_busy);
        let current = || self.artwork_round.load(Ordering::SeqCst) == round;
        if !current() {
            return;
        }
        self.artwork.retain(wanted);
        let Some(client) = client else { return };
        for image in wanted {
            if !current() {
                return;
            }
            match self.artwork.fetch(&client, image) {
                Ok(()) => {}
                // Tried again when the server is back.
                Err(jellyglass_core::Error::Network(e)) => {
                    return log::info!("artwork not saved yet: {e}")
                }
                Err(e) => log::warn!("artwork not saved: {e}"),
            }
        }
    }

    fn download(&self, cmd: DownloadCmd) {
        let Ok(e) = self.engine() else { return };
        let result = match &cmd {
            DownloadCmd::Pause(id) => e.pause(id),
            DownloadCmd::Resume(id) => e.resume(id),
            DownloadCmd::Restart(id) => e.restart(id),
            DownloadCmd::Delete(id) => e.delete(id),
            DownloadCmd::PauseAll => {
                e.pause_all();
                Ok(())
            }
            DownloadCmd::ResumeAll => {
                e.resume_all();
                Ok(())
            }
            DownloadCmd::Enable(on) => {
                e.set_enabled(*on);
                Ok(())
            }
            DownloadCmd::NetworkAvailable => {
                e.notify_network_available();
                Ok(())
            }
            DownloadCmd::Refresh => Ok(()),
        };
        if let Err(e) = result {
            self.inbox.push(Msg::DownloadFailed(e.into()));
        }
        self.inbox.push(Msg::Jobs {
            jobs: e.snapshots(),
            issues: e.recovery_issues(),
            idle: e.is_idle(),
        });
    }

    // ---- Radarr and Sonarr ----------------------------------------------------------------------

    fn use_arr(&self, service: Service, config: ArrConfig) -> ArrInfo {
        redact::register(config.api_key());
        let client = ArrClient::new(service, config);
        let info = arr_info(&client);
        lock(&self.arr)[service as usize] = Some(client);
        info
    }

    fn save_arr(
        &self,
        service: Service,
        url: &str,
        api_key: &str,
    ) -> Result<(jellyglass_arr::ConnectionTest, ArrInfo), AppError> {
        // The form does not show the saved key, so an empty field means "unchanged".
        let old = self.arr(service).filter(|_| api_key.trim().is_empty());
        let config = ArrConfig::new(
            service,
            url,
            old.as_ref().map_or(api_key, |c| c.config().api_key()),
        )?;
        redact::register(config.api_key());
        let test = ArrClient::new(service, config.clone()).test_connection()?;
        if test.wrong_app {
            let message = format!(
                "This is the address of {}, not {}.",
                test.status.app_name,
                service.label()
            );
            return Err(AppError::new(ErrorKind::ServerRefused, message, ""));
        }
        let saved = SavedArr {
            url: config.url().to_owned(),
            api_key: config.api_key().to_owned(),
        };
        let text = serde_json::to_string(&saved).map_err(|e| AppError::platform(e.to_string()))?;
        self.secrets
            .save(secret_name(service), &text)
            .map_err(AppError::platform)?;
        Ok((test, self.use_arr(service, config)))
    }
}

fn not_set_up(service: Service) -> AppError {
    AppError::new(
        ErrorKind::ServerRefused,
        format!("{} is not set up.", service.label()),
        "",
    )
}

fn session(
    id: String,
    item_id: &str,
    source_id: String,
    play_session_id: String,
    local: bool,
    r: &PlayRequest,
) -> PlaybackSession {
    PlaybackSession {
        id,
        item_id: item_id.to_owned(),
        source_id,
        play_session_id,
        local,
        position_ms: r.start_ms,
        audio_index: r.audio_index,
        subtitle_index: r.subtitle_index,
        updated_at: now(),
    }
}
