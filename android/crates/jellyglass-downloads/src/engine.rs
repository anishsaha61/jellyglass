//! Job table, queue and scheduling. All public methods are synchronous and thread-safe.

use std::{
    collections::{BTreeMap, VecDeque},
    fs::{self, File},
    path::Path,
    sync::{
        Arc, Condvar, Mutex, MutexGuard, PoisonError, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc::{Receiver, SyncSender, TrySendError, sync_channel},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tokio::{runtime::Runtime, sync::Notify};
use tokio_util::sync::CancellationToken;

use crate::{
    Blocked, Config, DownloadSpec, Error, ErrorKind, Event, Phase, RecoveryIssue, Result, ServerConfig, Snapshot, Status,
    SubtitleSnapshot, SubtitleStatus,
    http::Transport,
    model::valid_id,
    store::{self, JobDir, JobRecord},
    worker::{self, JobContext, Outcome},
};

const EVENT_BUFFER: usize = 1024;
const SPEED_WINDOW: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = Duration::from_secs(30);

pub struct DownloadEngine {
    inner: Arc<Inner>,
    runtime: Option<Runtime>,
}

pub(crate) struct Inner {
    pub config: Config,
    pub transport: Arc<dyn Transport>,
    /// Wakes connections that are waiting to retry.
    pub network: Notify,
    runtime: tokio::runtime::Handle,
    state: Mutex<State>,
    job_stopped: Condvar,
    subscribers: Mutex<Vec<SyncSender<Event>>>,
    issues: Mutex<Vec<RecoveryIssue>>,
    lock_file: File,
}

struct State {
    jobs: BTreeMap<String, Job>,
    servers: BTreeMap<String, Arc<ServerConfig>>,
    next_seq: u64,
    enabled: bool,
    closed: bool,
    segments: usize,
    max_active_jobs: usize,
    idle: bool,
}

struct Job {
    record: JobRecord,
    dir: JobDir,
    live: Arc<Live>,
    /// Present while a worker exists, even if `record.status` already says paused.
    worker: Option<CancellationToken>,
    /// Being deleted or restarted: must not be scheduled.
    held: bool,
}

/// Counters shared between a worker and snapshots. They outlive a single run.
#[derive(Default)]
pub(crate) struct Live {
    /// 0 = unknown.
    pub total: AtomicU64,
    pub downloaded: AtomicU64,
    pub media_complete: AtomicBool,
    pub receiving: AtomicUsize,
    pub waiting: AtomicUsize,
    pub detail: Mutex<LiveDetail>,
}

#[derive(Default)]
pub(crate) struct LiveDetail {
    pub phase: Option<Phase>,
    pub last_error: Option<Error>,
    pub subtitles: Vec<SubtitleStatus>,
    samples: VecDeque<(Instant, u64)>,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Live {
    pub fn set_phase(&self, phase: Phase) {
        lock(&self.detail).phase = Some(phase);
    }

    fn sample(&self) {
        let (now, bytes) = (Instant::now(), self.downloaded.load(Ordering::Relaxed));
        let samples = &mut lock(&self.detail).samples;
        samples.push_back((now, bytes));
        while samples.len() > 2 && now - samples[1].0 >= SPEED_WINDOW {
            samples.pop_front();
        }
    }
}

impl LiveDetail {
    fn bytes_per_second(&self) -> u64 {
        match (self.samples.front(), self.samples.back()) {
            (Some((t0, b0)), Some((t1, b1))) if t1 > t0 => (b1.saturating_sub(*b0) as f64 / (*t1 - *t0).as_secs_f64()) as u64,
            _ => 0,
        }
    }
}

impl Job {
    fn snapshot(&self, enabled: bool, has_server: bool) -> Snapshot {
        let JobRecord { spec, status, .. } = &self.record;
        let running = *status == Status::Running;
        let detail = lock(&self.live.detail);
        let downloaded = self.live.downloaded.load(Ordering::Relaxed);
        let total = Some(self.live.total.load(Ordering::Relaxed)).filter(|t| *t > 0);
        let speed = if running { detail.bytes_per_second() } else { 0 };
        let connections = if running { self.live.receiving.load(Ordering::Relaxed) } else { 0 };
        let retrying = running && connections == 0 && self.live.waiting.load(Ordering::Relaxed) > 0;
        let subtitles = spec.subtitles.iter().zip(&detail.subtitles);
        Snapshot {
            id: spec.id.clone(),
            server_id: spec.server_id.clone(),
            title: spec.title.clone(),
            metadata: spec.metadata.clone(),
            priority: spec.priority,
            status: *status,
            phase: detail.phase.filter(|_| running),
            blocked: match status {
                Status::Queued if !enabled => Some(Blocked::EngineDisabled),
                Status::Queued if !has_server => Some(Blocked::NoServer),
                _ => None,
            },
            downloaded,
            total,
            bytes_per_second: speed,
            eta_seconds: total.filter(|_| speed > 0).map(|t| t.saturating_sub(downloaded).div_ceil(speed)),
            connections,
            retrying,
            error: if retrying { detail.last_error.clone() } else { self.record.error.clone() },
            media_path: self.live.media_complete.load(Ordering::Acquire).then(|| self.dir.file(&spec.file_name)),
            subtitles: subtitles
                .map(|(s, status)| SubtitleSnapshot { key: s.key.clone(), path: self.dir.file(&s.file_name), status: status.clone() })
                .collect(),
            added_at_ms: self.record.added_at_ms,
        }
    }

    fn set_status(&mut self, status: Status, error: Option<Error>) {
        self.record.status = status;
        self.record.error = error;
    }

    /// Persists the record. `Running` is stored as `Queued`, which is what it must become after a crash.
    fn save(&self) -> Result<()> {
        let mut record = self.record.clone();
        if record.status == Status::Running {
            record.status = Status::Queued;
        }
        record.subtitles = lock(&self.live.detail).subtitles.clone();
        Ok(store::save(&self.dir.record(), &record)?)
    }

    /// For places where the change has already happened and must not be undone by a full disk.
    fn save_or_log(&self) {
        if let Err(e) = self.save() {
            log::warn!("cannot save the state of download {}: {e}", self.record.spec.id);
        }
    }

    /// Makes counters agree with the disk.
    fn reload(&self) -> Result<()> {
        let progress = self.dir.load_progress(&self.record.spec)?;
        let live = &self.live;
        live.total.store(progress.as_ref().map_or(0, |p| p.total), Ordering::Relaxed);
        live.downloaded.store(progress.as_ref().map_or(0, |p| p.downloaded()), Ordering::Relaxed);
        live.media_complete.store(self.dir.media_is_complete(&self.record.spec, progress.as_ref()), Ordering::Release);
        Ok(())
    }

    fn has_unfinished_subtitles(&self) -> bool {
        lock(&self.live.detail).subtitles.iter().any(|s| *s != SubtitleStatus::Done)
    }
}

impl State {
    fn job(&mut self, id: &str) -> Result<&mut Job> {
        self.jobs.get_mut(id).ok_or_else(|| Error::unknown(id))
    }

    fn snapshot(&self, job: &Job) -> Snapshot {
        job.snapshot(self.enabled, self.servers.contains_key(&job.record.spec.server_id))
    }

    fn next_job(&self) -> Option<String> {
        if !self.enabled || self.closed {
            return None;
        }
        self.jobs
            .values()
            .filter(|j| j.record.status == Status::Queued && j.worker.is_none() && !j.held)
            .filter(|j| self.servers.contains_key(&j.record.spec.server_id))
            .min_by_key(|j| (std::cmp::Reverse(j.record.spec.priority), j.record.seq))
            .map(|j| j.record.spec.id.clone())
    }

    fn active(&self) -> usize {
        self.jobs.values().filter(|j| j.worker.is_some()).count()
    }
}

impl Inner {
    fn emit(&self, event: Event) {
        lock(&self.subscribers).retain(|s| match s.try_send(event.clone()) {
            Ok(()) => true,
            // A slow reader misses events; snapshots are the source of truth.
            Err(TrySendError::Full(_)) => true,
            Err(TrySendError::Disconnected(_)) => false,
        });
    }

    fn emit_changed(&self, state: &State, id: &str) {
        if let Some(job) = state.jobs.get(id) {
            self.emit(Event::Changed { job: Box::new(state.snapshot(job)) });
        }
    }

    /// Starts whatever may start. Called after every change.
    fn schedule(self: &Arc<Self>, state: &mut State) {
        while state.active() < state.max_active_jobs {
            let Some(id) = state.next_job() else { break };
            let segments = state.segments;
            let job = state.jobs.get_mut(&id).expect("next_job returns existing jobs");
            let server = state.servers[&job.record.spec.server_id].clone();
            let cancel = CancellationToken::new();
            job.worker = Some(cancel.clone());
            job.set_status(Status::Running, None);
            {
                let mut detail = lock(&job.live.detail);
                detail.phase = Some(Phase::Preparing);
                detail.last_error = None;
                detail.samples.clear();
            }
            let context = JobContext {
                engine: self.clone(),
                spec: Arc::new(job.record.spec.clone()),
                dir: job.dir.clone(),
                live: job.live.clone(),
                server,
                cancel,
                segments,
            };
            log::info!("download {id} started");
            self.emit_changed(state, &id);
            let inner = self.clone();
            self.runtime.spawn(async move {
                let result = tokio::spawn(worker::run(context)).await;
                inner.finished(&id, result.unwrap_or_else(|e| {
                    let what = if e.is_panic() { "worker panicked" } else { "worker aborted" };
                    Outcome::Failed(Error::new(ErrorKind::Internal, what))
                }));
            });
        }
        let idle = state.active() == 0;
        if idle && !state.idle {
            self.emit(Event::Idle);
        }
        state.idle = idle;
    }

    fn finished(self: &Arc<Self>, id: &str, outcome: Outcome) {
        let mut state = lock(&self.state);
        let Some(job) = state.jobs.get_mut(id) else { return };
        job.worker = None;
        job.live.receiving.store(0, Ordering::Relaxed);
        job.live.waiting.store(0, Ordering::Relaxed);
        match outcome {
            // The media is there, so this wins even over a pause that came a moment too late.
            Outcome::Completed => {
                log::info!("download {id} completed");
                job.set_status(Status::Completed, None);
            }
            Outcome::Failed(error) if job.record.status == Status::Running => {
                log::warn!("download {id} failed: {error}");
                job.set_status(Status::Failed, Some(error));
            }
            // Whoever stopped the worker has already set the status.
            Outcome::Stopped | Outcome::Failed(_) => {
                if job.record.status == Status::Running {
                    job.set_status(Status::Queued, None);
                }
            }
        }
        if !job.held {
            job.save_or_log();
        }
        self.job_stopped.notify_all();
        self.emit_changed(&state, id);
        self.schedule(&mut state);
    }

    /// Bytes other active downloads still have to write.
    pub fn reserved_by_others(&self, id: &str) -> u64 {
        let state = lock(&self.state);
        let others = state.jobs.iter().filter(|(other, j)| j.worker.is_some() && *other != id);
        others
            .map(|(_, j)| j.live.total.load(Ordering::Relaxed).saturating_sub(j.live.downloaded.load(Ordering::Relaxed)))
            .sum()
    }

    pub fn free_space(&self) -> std::io::Result<u64> {
        match &self.config.free_space {
            Some(f) => f(&self.config.root),
            None => store::free_space(&self.config.root),
        }
    }

    fn progress_tick(&self) {
        let state = lock(&self.state);
        for job in state.jobs.values().filter(|j| j.record.status == Status::Running) {
            job.live.sample();
            self.emit(Event::Progress { job: Box::new(state.snapshot(job)) });
        }
    }

    /// Stops the job's worker, waits for it and runs `action` while nothing can start it again.
    fn with_stopped<T>(self: &Arc<Self>, id: &str, action: impl FnOnce(&mut State) -> Result<T>) -> Result<T> {
        let mut state = lock(&self.state);
        let job = state.job(id)?;
        if job.held {
            return Err(Error::new(ErrorKind::InvalidState, "the download is already being deleted or restarted"));
        }
        job.held = true;
        if let Some(worker) = &job.worker {
            worker.cancel();
        }
        let waiting = |s: &mut State| s.jobs.get(id).is_some_and(|j| j.worker.is_some());
        let (mut state, _) = self.job_stopped.wait_timeout_while(state, STOP_TIMEOUT, waiting).unwrap_or_else(PoisonError::into_inner);
        let job = state.job(id)?;
        job.held = false;
        if job.worker.is_some() {
            return Err(Error::new(ErrorKind::Internal, "the download did not stop in time"));
        }
        let result = action(&mut state);
        if result.is_err()
            && let Ok(job) = state.job(id)
        {
            // The action may have been partially applied.
            let _ = job.reload();
        }
        self.emit_changed(&state, id);
        self.schedule(&mut state);
        result
    }
}

impl DownloadEngine {
    /// Loads all jobs from `config.root`. Jobs that were running when the process died are queued again and continue
    /// once their server is known.
    pub fn open(config: Config, transport: Arc<dyn Transport>) -> Result<Self> {
        if config.chunk_size == 0 || config.checkpoint_interval.is_zero() || config.progress_interval.is_zero() {
            return Err(Error::new(ErrorKind::InvalidSpec, "chunk_size and intervals must not be zero"));
        }
        fs::create_dir_all(&config.root)?;
        let lock_file = store::lock_root(&config.root)?;
        let (jobs, issues) = load_jobs(&config.root)?;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("jg-download")
            .enable_all()
            .build()?;
        let state = State {
            next_seq: jobs.values().map(|j| j.record.seq + 1).max().unwrap_or(0),
            jobs,
            servers: BTreeMap::new(),
            enabled: config.start_enabled,
            closed: false,
            segments: config.segments.clamp(1, 8),
            max_active_jobs: config.max_active_jobs.max(1),
            idle: true,
        };
        let inner = Arc::new(Inner {
            transport,
            network: Notify::new(),
            runtime: runtime.handle().clone(),
            state: Mutex::new(state),
            job_stopped: Condvar::new(),
            subscribers: Mutex::default(),
            issues: Mutex::new(issues),
            lock_file,
            config,
        });
        let (interval, weak): (_, Weak<Inner>) = (inner.config.progress_interval, Arc::downgrade(&inner));
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(interval).await;
                let Some(inner) = weak.upgrade() else { break };
                inner.progress_tick();
            }
        });
        Ok(Self { inner, runtime: Some(runtime) })
    }

    /// Events from now on. The channel holds 1024 events; if the reader falls behind, newer ones are dropped, so
    /// treat events as hints and `snapshots` as the truth.
    pub fn subscribe(&self) -> Receiver<Event> {
        let (tx, rx) = sync_channel(EVENT_BUFFER);
        lock(&self.inner.subscribers).push(tx);
        rx
    }

    /// Registers or updates a server. Jobs that failed for lack of a valid token, trust or connection are queued
    /// again; running jobs switch over to a changed address or token without losing data.
    pub fn set_server(&self, server: ServerConfig) {
        let mut guard = lock(&self.inner.state);
        let state = &mut *guard;
        let id = server.server_id.clone();
        let changed = state.servers.get(&id).is_none_or(|old| **old != server);
        state.servers.insert(id.clone(), Arc::new(server));
        let mut affected = Vec::new();
        for (job_id, job) in state.jobs.iter_mut().filter(|(_, j)| j.record.spec.server_id == id) {
            if job.record.status == Status::Running && changed {
                job.set_status(Status::Queued, None);
                if let Some(worker) = &job.worker {
                    worker.cancel();
                }
            } else if job.record.status == Status::Failed
                && let Some(ErrorKind::Auth | ErrorKind::Tls | ErrorKind::Network) = job.record.error.as_ref().map(|e| e.kind)
            {
                job.set_status(Status::Queued, None);
                job.save_or_log();
            } else {
                continue;
            }
            affected.push(job_id.clone());
        }
        for job_id in affected {
            self.inner.emit_changed(state, &job_id);
        }
        self.inner.schedule(state);
    }

    /// Forgets a server's credentials (sign-out). Its running jobs stop and stay queued.
    pub fn remove_server(&self, server_id: &str) {
        let mut guard = lock(&self.inner.state);
        guard.servers.remove(server_id);
        self.stop_running(&mut guard, Status::Queued, |j| j.record.spec.server_id == server_id);
    }

    fn stop_running(&self, state: &mut State, status: Status, filter: impl Fn(&Job) -> bool) {
        let mut affected = Vec::new();
        for (id, job) in state.jobs.iter_mut().filter(|(_, j)| j.record.status == Status::Running && filter(j)) {
            job.set_status(status, None);
            job.save_or_log();
            if let Some(worker) = &job.worker {
                worker.cancel();
            }
            affected.push(id.clone());
        }
        for id in affected {
            self.inner.emit_changed(state, &id);
        }
        self.inner.schedule(state);
    }

    pub fn enqueue(&self, spec: DownloadSpec) -> Result<Snapshot> {
        let spec = spec.validate()?;
        let id = spec.id.clone();
        let mut state = lock(&self.inner.state);
        if state.closed {
            return Err(Error::new(ErrorKind::InvalidState, "the engine is shut down"));
        }
        // Compare as the file system might.
        if state.jobs.keys().any(|k| k.eq_ignore_ascii_case(&id)) {
            return Err(Error::new(ErrorKind::AlreadyExists, format!("download {id} already exists")));
        }
        let dir = JobDir(self.inner.config.root.join(&id));
        fs::create_dir_all(dir.files())?;
        let subtitles = vec![SubtitleStatus::Pending; spec.subtitles.len()];
        let live = Live::default();
        lock(&live.detail).subtitles = subtitles.clone();
        let added_at_ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        let record = JobRecord { spec, status: Status::Queued, error: None, seq: state.next_seq, added_at_ms, subtitles };
        let job = Job { record, dir, live: Arc::new(live), worker: None, held: false };
        // A directory whose description was lost keeps its media if it is for the same file.
        if let Err(e) = job.reload().and_then(|()| job.save()) {
            remove_if_empty(&job.dir);
            return Err(e);
        }
        state.next_seq += 1;
        state.jobs.insert(id.clone(), job);
        lock(&self.inner.issues).retain(|i| i.id != id);
        self.inner.emit_changed(&state, &id);
        self.inner.schedule(&mut state);
        Ok(state.snapshot(&state.jobs[&id]))
    }

    /// Returns at once; the snapshot says `Paused` immediately while connections wind down in the background.
    pub fn pause(&self, id: &str) -> Result<()> {
        let mut state = lock(&self.inner.state);
        let job = state.job(id)?;
        match job.record.status {
            Status::Paused => return Ok(()),
            Status::Completed => return Err(Error::new(ErrorKind::InvalidState, "the download is complete")),
            Status::Queued | Status::Running | Status::Failed => {}
        }
        job.set_status(Status::Paused, None);
        if let Some(worker) = &job.worker {
            worker.cancel();
        }
        job.save_or_log();
        self.inner.emit_changed(&state, id);
        self.inner.schedule(&mut state);
        Ok(())
    }

    /// Queues a paused or failed job, or a completed one with failed subtitles. Continues from the saved bytes.
    pub fn resume(&self, id: &str) -> Result<()> {
        let mut state = lock(&self.inner.state);
        let job = state.job(id)?;
        match job.record.status {
            Status::Queued | Status::Running => return Ok(()),
            Status::Completed if !job.has_unfinished_subtitles() => return Ok(()),
            Status::Completed | Status::Paused | Status::Failed => {}
        }
        if job.worker.is_none() {
            job.reload()?;
        }
        job.set_status(Status::Queued, None);
        job.save_or_log();
        self.inner.emit_changed(&state, id);
        self.inner.schedule(&mut state);
        Ok(())
    }

    pub fn pause_all(&self) {
        self.each(|s| matches!(s, Status::Queued | Status::Running), |id| self.pause(id));
    }

    /// Resumes paused jobs (not failed ones).
    pub fn resume_all(&self) {
        self.each(|s| s == Status::Paused, |id| self.resume(id));
    }

    fn each(&self, filter: impl Fn(Status) -> bool, action: impl Fn(&str) -> Result<()>) {
        let ids: Vec<String> = {
            let state = lock(&self.inner.state);
            let mut jobs: Vec<&Job> = state.jobs.values().filter(|j| filter(j.record.status)).collect();
            // Queued first, so that pausing a running job does not briefly start the next one.
            jobs.sort_by_key(|j| (j.record.status == Status::Running, j.record.seq));
            jobs.iter().map(|j| j.record.spec.id.clone()).collect()
        };
        for id in ids {
            if let Err(e) = action(&id) {
                log::debug!("download {id} skipped: {e}");
            }
        }
    }

    /// Discards the downloaded data and queues the job from zero. The only way out of `RemoteChanged`.
    pub fn restart(&self, id: &str) -> Result<()> {
        self.inner.with_stopped(id, |state| {
            let job = state.job(id)?;
            job.live.media_complete.store(false, Ordering::Release);
            job.dir.discard_media(&job.record.spec)?;
            job.reload()?;
            lock(&job.live.detail).subtitles.fill(SubtitleStatus::Pending);
            job.set_status(Status::Queued, None);
            job.save()
        })
    }

    /// Cancels the job if needed and deletes its files, whatever its status. Also accepts the ID of a
    /// `RecoveryIssue`. Waits for the worker to stop.
    pub fn delete(&self, id: &str) -> Result<()> {
        let root = &self.inner.config.root;
        let known = lock(&self.inner.state).jobs.contains_key(id);
        if known {
            return self.inner.with_stopped(id, |state| {
                discard_dir(root, &state.job(id)?.dir.0)?;
                state.jobs.remove(id);
                self.inner.emit(Event::Removed { id: id.to_owned() });
                Ok(())
            });
        }
        // Held so that `enqueue` cannot adopt the directory meanwhile.
        let _state = lock(&self.inner.state);
        let mut issues = lock(&self.inner.issues);
        if !issues.iter().any(|i| i.id == id) {
            return Err(Error::unknown(id));
        }
        discard_dir(root, &root.join(id))?;
        issues.retain(|i| i.id != id);
        self.inner.emit(Event::Removed { id: id.to_owned() });
        Ok(())
    }

    /// Affects which job starts next; running jobs are not interrupted.
    pub fn set_priority(&self, id: &str, priority: i32) -> Result<()> {
        let mut state = lock(&self.inner.state);
        let job = state.job(id)?;
        job.record.spec.priority = priority;
        job.save_or_log();
        self.inner.emit_changed(&state, id);
        Ok(())
    }

    /// Connections per download (1-8, for jobs started from now on) and number of parallel downloads.
    pub fn set_limits(&self, segments: usize, max_active_jobs: usize) {
        let mut state = lock(&self.inner.state);
        state.segments = segments.clamp(1, 8);
        state.max_active_jobs = max_active_jobs.max(1);
        self.inner.schedule(&mut state);
    }

    /// Master switch for conditions outside the user's control (no Wi-Fi, metered network). Disabling stops running
    /// jobs but leaves them queued; paused jobs are unaffected either way.
    pub fn set_enabled(&self, enabled: bool) {
        let mut state = lock(&self.inner.state);
        if state.enabled == enabled {
            return;
        }
        state.enabled = enabled;
        self.stop_running(&mut state, Status::Queued, |_| !enabled);
    }

    /// Call when connectivity returns: retries now instead of after the back-off, and re-queues jobs that had
    /// already given up because of the network.
    pub fn notify_network_available(&self) {
        let mut state = lock(&self.inner.state);
        let failed = |j: &Job| {
            j.record.status == Status::Failed && j.record.error.as_ref().is_some_and(|e| matches!(e.kind, ErrorKind::Network | ErrorKind::Server))
        };
        let ids: Vec<String> = state.jobs.iter().filter(|(_, j)| failed(j)).map(|(id, _)| id.clone()).collect();
        for id in ids {
            if let Ok(job) = state.job(&id) {
                job.set_status(Status::Queued, None);
                job.save_or_log();
            }
            self.inner.emit_changed(&state, &id);
        }
        self.inner.network.notify_waiters();
        self.inner.schedule(&mut state);
    }

    pub fn snapshot(&self, id: &str) -> Option<Snapshot> {
        let state = lock(&self.inner.state);
        state.jobs.get(id).map(|j| state.snapshot(j))
    }

    /// All jobs in the order they were added.
    pub fn snapshots(&self) -> Vec<Snapshot> {
        let state = lock(&self.inner.state);
        let mut jobs: Vec<&Job> = state.jobs.values().collect();
        jobs.sort_by_key(|j| j.record.seq);
        jobs.into_iter().map(|j| state.snapshot(j)).collect()
    }

    /// Nothing is running and nothing can start.
    pub fn is_idle(&self) -> bool {
        lock(&self.inner.state).active() == 0
    }

    /// Directories whose job description is unreadable. Nothing was deleted: enqueue the same ID again to adopt the
    /// saved media, or `delete` it.
    pub fn recovery_issues(&self) -> Vec<RecoveryIssue> {
        lock(&self.inner.issues).clone()
    }

    /// Stops all work, saving progress, and waits for it. Unfinished jobs stay queued for the next `open`.
    /// Also done on drop.
    pub fn shutdown(&self) {
        let mut state = lock(&self.inner.state);
        state.closed = true;
        self.stop_running(&mut state, Status::Queued, |_| true);
        let result = self.inner.job_stopped.wait_timeout_while(state, STOP_TIMEOUT, |s| s.active() > 0);
        if result.unwrap_or_else(PoisonError::into_inner).1.timed_out() {
            log::warn!("downloads did not stop in time");
        }
    }
}

impl Drop for DownloadEngine {
    fn drop(&mut self) {
        self.shutdown();
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
        // Closing the file is not enough: a finishing task may still hold a reference to it for a moment.
        if self.is_idle() {
            store::unlock_root(&self.inner.lock_file);
        }
    }
}

/// Renames first, so that a crash cannot leave a half-deleted job behind.
fn discard_dir(root: &Path, dir: &Path) -> Result<()> {
    let trash = (0..).map(|n| root.join(format!(".trash-{n}"))).find(|p| !p.exists()).expect("unbounded");
    match fs::rename(dir, &trash) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        other => other?,
    }
    if let Err(e) = fs::remove_dir_all(&trash) {
        log::warn!("cannot remove deleted files yet: {e}");
    }
    Ok(())
}

/// Only ever removes empty directories.
fn remove_if_empty(dir: &JobDir) -> bool {
    if dir.0.read_dir().is_ok_and(|mut d| d.any(|e| e.is_ok_and(|e| e.file_name() != "files"))) {
        return false;
    }
    let _ = fs::remove_dir(dir.files());
    fs::remove_dir(&dir.0).is_ok()
}

fn load_jobs(root: &Path) -> Result<(BTreeMap<String, Job>, Vec<RecoveryIssue>)> {
    let (mut jobs, mut issues) = (BTreeMap::new(), Vec::new());
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let Ok(id) = entry.file_name().into_string() else { continue };
        if !entry.file_type()?.is_dir() {
            continue;
        }
        if id.starts_with(".trash-") {
            if let Err(e) = fs::remove_dir_all(entry.path()) {
                log::warn!("cannot remove deleted files yet: {e}");
            }
            continue;
        }
        if !valid_id(&id) {
            continue;
        }
        let dir = JobDir(entry.path());
        // Killed while the job was being created.
        if remove_if_empty(&dir) {
            continue;
        }
        match load_job(&id, dir) {
            Ok(job) => {
                jobs.insert(id, job);
            }
            Err(e) => {
                log::warn!("download {id} cannot be restored: {e}");
                issues.push(RecoveryIssue { id, message: e.message });
            }
        }
    }
    Ok((jobs, issues))
}

fn load_job(id: &str, dir: JobDir) -> Result<Job> {
    let unreadable = || Error::new(ErrorKind::Storage, "the saved description of this download is unreadable");
    let mut record: JobRecord = store::load(&dir.record())?.ok_or_else(unreadable)?;
    record.spec = record.spec.validate()?;
    if record.spec.id != id {
        return Err(unreadable());
    }
    fs::create_dir_all(dir.files())?;
    record.subtitles.resize(record.spec.subtitles.len(), SubtitleStatus::Pending);
    for (sub, status) in record.spec.subtitles.iter().zip(&mut record.subtitles) {
        if *status == SubtitleStatus::Done && !dir.file(&sub.file_name).is_file() {
            *status = SubtitleStatus::Pending;
        }
    }
    let live = Live::default();
    lock(&live.detail).subtitles = record.subtitles.clone();
    let mut job = Job { record, dir, live: Arc::new(live), worker: None, held: false };
    job.reload()?;
    if job.record.status == Status::Completed && !job.live.media_complete.load(Ordering::Acquire) {
        job.set_status(Status::Failed, Some(Error::new(ErrorKind::Storage, "the downloaded file is missing or damaged")));
    }
    Ok(job)
}
