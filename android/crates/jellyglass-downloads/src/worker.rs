//! Downloads one job. Rule for everything here: saved bytes and their claims are never removed; only
//! `DownloadEngine::restart` and `delete` do that.

use std::{
    collections::VecDeque,
    fs::{self, File},
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bytes::{Bytes, BytesMut};
use futures_util::{StreamExt, stream::BoxStream};
use http::{HeaderMap, HeaderName, HeaderValue, header};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::{
    AuthStyle, DownloadSpec, Error, ErrorKind, Phase, ServerConfig, SubtitleSpec, SubtitleStatus,
    engine::{Inner, Live, lock},
    http::{Request, Response, TransportError, TransportErrorKind},
    model::percent_encode,
    store::{self, JobDir, Progress},
};

/// Per connection. Bytes still in the buffer are lost in a kill, so keep it small.
const WRITE_BUFFER: usize = 256 << 10;
const MAX_CHUNKS: u64 = 4096;
const MAX_SUBTITLE: usize = 32 << 20;
const SUBTITLE_RETRIES: u32 = 3;

pub(crate) struct JobContext {
    pub engine: Arc<Inner>,
    pub spec: Arc<DownloadSpec>,
    pub dir: JobDir,
    pub live: Arc<Live>,
    pub server: Arc<ServerConfig>,
    pub cancel: CancellationToken,
    pub segments: usize,
}

pub(crate) enum Outcome {
    Completed,
    Stopped,
    Failed(Error),
}

enum Fail {
    Stopped,
    Fatal(Error),
    Retry(Error, Option<Duration>),
    /// The server answered a Range request with the whole file.
    RangeIgnored,
}

impl From<Error> for Fail {
    fn from(e: Error) -> Self {
        Fail::Fatal(e)
    }
}

impl From<io::Error> for Fail {
    fn from(e: io::Error) -> Self {
        Fail::Fatal(e.into())
    }
}

fn fatal<T>(kind: ErrorKind, message: impl Into<String>) -> Result<T, Fail> {
    Err(Fail::Fatal(Error::new(kind, message)))
}

/// The layout of the media file and what is already in it.
struct Plan {
    source: String,
    total: u64,
    chunk_size: u64,
    done: Vec<AtomicU64>,
    etag: Option<String>,
    last_modified: Option<String>,
}

impl Plan {
    fn new(p: Progress) -> Self {
        Self {
            source: p.source,
            total: p.total,
            chunk_size: p.chunk_size,
            done: p.done.into_iter().map(AtomicU64::new).collect(),
            etag: p.etag,
            last_modified: p.last_modified,
        }
    }

    fn progress(&self) -> Progress {
        Progress {
            source: self.source.clone(),
            total: self.total,
            chunk_size: self.chunk_size,
            done: self.done.iter().map(|d| d.load(Ordering::Acquire)).collect(),
            etag: self.etag.clone(),
            last_modified: self.last_modified.clone(),
        }
    }

    fn downloaded(&self) -> u64 {
        self.done.iter().map(|d| d.load(Ordering::Acquire)).sum()
    }

    /// First missing byte and end of a chunk.
    fn missing(&self, index: usize) -> (u64, u64) {
        let start = index as u64 * self.chunk_size;
        let end = start + Progress::chunk_len(self.total, self.chunk_size, index);
        (start + self.done[index].load(Ordering::Acquire), end)
    }

    /// The same file as before, as far as the server lets us tell?
    fn check_identity(&self, remote: &Remote) -> Result<(), Fail> {
        let differs = |a: &Option<String>, b: &Option<String>| matches!((a, b), (Some(a), Some(b)) if a != b);
        if remote.total.is_some_and(|t| t != self.total)
            || differs(&self.etag, &remote.etag)
            || differs(&self.last_modified, &remote.last_modified)
        {
            return fatal(ErrorKind::RemoteChanged, "the file on the server has changed since this download started");
        }
        Ok(())
    }
}

struct Remote {
    total: Option<u64>,
    ranges: bool,
    etag: Option<String>,
    last_modified: Option<String>,
}

fn text(headers: &HeaderMap, name: HeaderName) -> Option<String> {
    headers.get(name)?.to_str().ok().map(str::to_owned)
}

impl Remote {
    fn new(headers: &HeaderMap, total: Option<u64>, ranges: bool) -> Self {
        Self { total, ranges, etag: text(headers, header::ETAG), last_modified: text(headers, header::LAST_MODIFIED) }
    }
}

/// `bytes 0-9/100` -> `(0, 9, 100)`
fn content_range(headers: &HeaderMap) -> Option<(u64, u64, u64)> {
    let value = text(headers, header::CONTENT_RANGE)?;
    let (range, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let (start, end, total) = (start.trim().parse().ok()?, end.trim().parse().ok()?, total.trim().parse().ok()?);
    (start <= end && end < total).then_some((start, end, total))
}

fn content_length(headers: &HeaderMap) -> Option<u64> {
    text(headers, header::CONTENT_LENGTH)?.trim().parse().ok()
}

/// Login pages and error documents delivered with a success status (captive portals, reverse proxies).
fn check_media_type(headers: &HeaderMap) -> Result<(), Fail> {
    let kind = text(headers, header::CONTENT_TYPE).unwrap_or_default().to_lowercase();
    if ["text/html", "application/json"].iter().any(|t| kind.starts_with(t)) {
        let e = Error::new(ErrorKind::BadResponse, format!("the server sent {kind} instead of the file"));
        return Err(Fail::Retry(e, None));
    }
    Ok(())
}

/// Counts consecutive attempts that brought nothing.
struct Backoff {
    attempts: u32,
    max: u32,
}

struct CountGuard<'a>(&'a AtomicUsize);

impl<'a> CountGuard<'a> {
    fn new(counter: &'a AtomicUsize) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(counter)
    }
}

impl Drop for CountGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(crate) async fn run(ctx: JobContext) -> Outcome {
    let ctx = Arc::new(ctx);
    let result = async {
        if !ctx.live.media_complete.load(Ordering::Acquire) {
            download_media(&ctx).await?;
            ctx.live.media_complete.store(true, Ordering::Release);
        }
        ctx.live.set_phase(Phase::Subtitles);
        download_subtitles(&ctx).await
    };
    match result.await {
        Ok(()) => Outcome::Completed,
        Err(Fail::Stopped) => Outcome::Stopped,
        Err(Fail::Fatal(e) | Fail::Retry(e, _)) => Outcome::Failed(e),
        Err(Fail::RangeIgnored) => Outcome::Failed(Error::new(ErrorKind::Internal, "range handling")),
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, Fail> {
    tokio::task::spawn_blocking(f).await.map_err(|_| Fail::Fatal(Error::new(ErrorKind::Internal, "file task failed")))
}

impl JobContext {
    fn transport_fail(&self, e: TransportError) -> Fail {
        let message = self.server.redact(&e.message);
        match e.kind {
            TransportErrorKind::Network => Fail::Retry(Error::new(ErrorKind::Network, message), None),
            TransportErrorKind::Tls => Fail::Fatal(Error::new(ErrorKind::Tls, message)),
            TransportErrorKind::InvalidRequest => Fail::Fatal(Error::new(ErrorKind::BadResponse, message)),
        }
    }

    fn stalled(&self) -> Fail {
        let seconds = self.engine.config.stall_timeout.as_secs();
        Fail::Retry(Error::new(ErrorKind::Network, format!("no data for {seconds} s")), None)
    }

    /// Sends a request and maps error statuses.
    async fn get(&self, path: &str, range: Option<(u64, u64)>, stop: &CancellationToken) -> Result<Response, Fail> {
        let mut url = format!("{}{path}", self.server.base_url.trim_end_matches('/'));
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("identity"));
        match self.server.auth {
            AuthStyle::Header => {
                let value = HeaderValue::from_str(&format!("MediaBrowser Token=\"{}\"", self.server.token));
                let Ok(mut value) = value else { return fatal(ErrorKind::Auth, "the access token has invalid characters") };
                value.set_sensitive(true);
                headers.insert(header::AUTHORIZATION, value);
            }
            AuthStyle::Query => {
                url.push(if path.contains('?') { '&' } else { '?' });
                url.push_str("ApiKey=");
                url.push_str(&percent_encode(&self.server.token));
            }
        }
        if let Some((start, end)) = range {
            headers.insert(header::RANGE, HeaderValue::from_str(&format!("bytes={start}-{}", end - 1)).expect("ASCII"));
        }
        let response = self.engine.transport.get(Request { url, headers });
        let response = tokio::select! {
            biased;
            () = stop.cancelled() => return Err(Fail::Stopped),
            r = tokio::time::timeout(self.engine.config.stall_timeout, response) => {
                r.map_err(|_| self.stalled())?.map_err(|e| self.transport_fail(e))?
            }
        };
        let status = response.status;
        if text(&response.headers, header::CONTENT_ENCODING).is_some_and(|e| !e.eq_ignore_ascii_case("identity")) {
            return fatal(ErrorKind::BadResponse, "the server compressed the file");
        }
        match status {
            200 | 206 => Ok(response),
            401 | 403 => fatal(ErrorKind::Auth, format!("the server refused access (HTTP {status})")),
            404 | 410 => fatal(ErrorKind::NotFound, format!("the file is not on the server (HTTP {status})")),
            408 | 429 | 500.. => {
                let after = text(&response.headers, header::RETRY_AFTER).and_then(|v| v.trim().parse().ok());
                Err(Fail::Retry(Error::new(ErrorKind::Server, format!("HTTP {status}")), after.map(Duration::from_secs)))
            }
            _ => fatal(ErrorKind::BadResponse, format!("unexpected HTTP {status}")),
        }
    }

    /// The next piece of a body, `None` at its end.
    async fn next(
        &self,
        body: &mut BoxStream<'static, Result<Bytes, TransportError>>,
        stop: &CancellationToken,
    ) -> Result<Option<Bytes>, Fail> {
        tokio::select! {
            biased;
            () = stop.cancelled() => Err(Fail::Stopped),
            r = tokio::time::timeout(self.engine.config.stall_timeout, body.next()) => {
                r.map_err(|_| self.stalled())?.transpose().map_err(|e| self.transport_fail(e))
            }
        }
    }

    fn backoff(&self) -> Backoff {
        Backoff { attempts: 0, max: self.engine.config.max_retries }
    }

    /// Passes everything but `Retry` through; for `Retry` waits, or gives up when the attempts are used up.
    async fn wait(&self, backoff: &mut Backoff, fail: Fail, stop: &CancellationToken) -> Result<(), Fail> {
        let Fail::Retry(error, after) = fail else { return Err(fail) };
        backoff.attempts += 1;
        if backoff.attempts > backoff.max {
            return Err(Fail::Fatal(error));
        }
        let config = &self.engine.config;
        let delay = config.retry_base.saturating_mul(1 << (backoff.attempts - 1).min(16)).min(config.retry_max);
        let delay = after.map_or(delay, |a| a.clamp(delay, delay.max(Duration::from_secs(300))));
        log::debug!("download {}: {error}; attempt {} in {delay:?}", self.spec.id, backoff.attempts + 1);
        lock(&self.live.detail).last_error = Some(error);
        let _waiting = CountGuard::new(&self.live.waiting);
        tokio::select! {
            biased;
            () = stop.cancelled() => Err(Fail::Stopped),
            () = self.engine.network.notified() => {
                backoff.attempts = 0;
                Ok(())
            }
            () = tokio::time::sleep(delay) => Ok(()),
        }
    }

    /// Free space must cover what is missing here and in other active downloads.
    async fn check_space(&self, missing: u64) -> Result<(), Fail> {
        let engine = self.engine.clone();
        let free = match blocking(move || engine.free_space()).await? {
            Ok(free) => free,
            Err(e) => {
                log::warn!("cannot determine free space: {e}");
                return Ok(());
            }
        };
        let needed = missing.saturating_add(self.engine.reserved_by_others(&self.spec.id)).saturating_add(self.engine.config.min_free_space);
        if free < needed {
            return fatal(ErrorKind::DiskFull, format!("not enough free space: {needed} bytes needed, {free} available"));
        }
        Ok(())
    }

    /// While running, only the reserve matters: the missing bytes were accounted for at the start.
    async fn check_reserve(&self) -> Result<(), Fail> {
        let engine = self.engine.clone();
        match blocking(move || engine.free_space()).await? {
            Ok(free) if free < self.engine.config.min_free_space => {
                fatal(ErrorKind::DiskFull, format!("only {free} bytes of free space left"))
            }
            _ => Ok(()),
        }
    }
}

// ---- media

async fn download_media(ctx: &Arc<JobContext>) -> Result<(), Fail> {
    let (dir, spec) = (ctx.dir.clone(), ctx.spec.clone());
    let saved = blocking(move || dir.load_progress(&spec)).await??;
    let remote = probe(ctx).await?;
    if let (Some(expected), Some(total)) = (ctx.spec.expected_size, remote.total)
        && expected != total
    {
        return fatal(ErrorKind::SizeMismatch, format!("expected {expected} bytes, the server has {total}"));
    }
    let saved = saved.filter(|p| p.downloaded() > 0);
    let Some(total) = remote.total else {
        if saved.is_some() {
            return fatal(ErrorKind::BadResponse, "the server no longer reports the file size, so the saved part cannot be continued");
        }
        return download_unsized(ctx).await;
    };
    let plan = match saved {
        Some(progress) => {
            let plan = Plan::new(progress);
            plan.check_identity(&remote)?;
            plan
        }
        None => {
            let chunk_size = ctx.engine.config.chunk_size.max(total.div_ceil(MAX_CHUNKS));
            Plan::new(Progress {
                source: ctx.spec.media_path.clone(),
                total,
                chunk_size,
                done: vec![0; total.div_ceil(chunk_size) as usize],
                etag: remote.etag,
                last_modified: remote.last_modified,
            })
        }
    };
    let plan = Arc::new(plan);
    let downloaded = plan.downloaded();
    ctx.live.total.store(total, Ordering::Relaxed);
    ctx.live.downloaded.store(downloaded, Ordering::Relaxed);
    ctx.check_space(total - downloaded).await?;

    let (dir, spec, first) = (ctx.dir.clone(), ctx.spec.clone(), plan.progress());
    let file = blocking(move || -> io::Result<File> {
        // A finished file that turned out short goes back to being a partial one.
        if !dir.part().exists() && dir.file(&spec.file_name).exists() {
            fs::rename(dir.file(&spec.file_name), dir.part())?;
        }
        dir.create_reserve()?;
        let file = File::options().create(true).truncate(false).write(true).open(dir.part())?;
        if file.metadata()?.len() != total {
            file.set_len(total)?;
        }
        store::save(&dir.progress(), &first)?;
        Ok(file)
    })
    .await??;
    let file = Arc::new(file);

    ctx.live.set_phase(Phase::Downloading);
    let mut ranges = remote.ranges;
    if ranges {
        match with_checkpoints(ctx, &plan, &file, true).await {
            Err(Fail::RangeIgnored) => ranges = false,
            other => other?,
        }
    }
    if !ranges {
        log::info!("download {}: server does not support ranges, using one connection", ctx.spec.id);
        with_checkpoints(ctx, &plan, &file, false).await?;
    }
    drop(file);
    ctx.live.set_phase(Phase::Verifying);
    finish_media(ctx, total, plan.progress()).await
}

/// Learns size, identity and Range support from a one-byte request (HEAD is not reliable across proxies).
async fn probe(ctx: &JobContext) -> Result<Remote, Fail> {
    let mut backoff = ctx.backoff();
    loop {
        let attempt = async {
            let mut response = ctx.get(&ctx.spec.media_path, Some((0, 1)), &ctx.cancel).await?;
            check_media_type(&response.headers)?;
            if response.status == 206 {
                let Some((0, 0, total)) = content_range(&response.headers) else {
                    return fatal(ErrorKind::BadResponse, "invalid Content-Range");
                };
                while ctx.next(&mut response.body, &ctx.cancel).await?.is_some() {}
                return Ok(Remote::new(&response.headers, Some(total), true));
            }
            let total = content_length(&response.headers);
            if total == Some(0) {
                return fatal(ErrorKind::BadResponse, "the file on the server is empty");
            }
            Ok(Remote::new(&response.headers, total, false))
        };
        match attempt.await {
            Ok(remote) => return Ok(remote),
            Err(fail) => ctx.wait(&mut backoff, fail, &ctx.cancel).await?,
        }
    }
}

/// Runs the transfer while periodically making progress durable; always ends with a checkpoint.
async fn with_checkpoints(ctx: &Arc<JobContext>, plan: &Arc<Plan>, file: &Arc<File>, ranges: bool) -> Result<(), Fail> {
    let stop = ctx.cancel.child_token();
    let mut tasks = JoinSet::new();
    if ranges {
        let incomplete = |i: &usize| {
            let (missing, end) = plan.missing(*i);
            missing < end
        };
        let pending = (0..plan.done.len()).filter(incomplete).collect::<VecDeque<_>>();
        let connections = ctx.segments.min(pending.len());
        let pending = Arc::new(Mutex::new(pending));
        for _ in 0..connections {
            let (ctx, plan, file, stop, pending) = (ctx.clone(), plan.clone(), file.clone(), stop.clone(), pending.clone());
            tasks.spawn(async move {
                loop {
                    let next = lock(&pending).pop_front();
                    let Some(index) = next else { return Ok(()) };
                    fetch_chunk(&ctx, &plan, &file, index, &stop).await?;
                }
            });
        }
    } else {
        let (ctx, plan, file, stop) = (ctx.clone(), plan.clone(), file.clone(), stop.clone());
        tasks.spawn(async move { fetch_whole(&ctx, &plan, &file, &stop).await });
    }

    let interval = ctx.engine.config.checkpoint_interval;
    let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut first_failure: Option<Fail> = None;
    let mut durable = plan.downloaded();
    loop {
        let result = tokio::select! {
            joined = tasks.join_next() => match joined {
                None => break,
                Some(Ok(result)) => result,
                Some(Err(_)) => fatal(ErrorKind::Internal, "connection task failed"),
            },
            _ = ticker.tick() => {
                let now = plan.downloaded();
                if now == durable {
                    continue;
                }
                durable = now;
                match checkpoint(ctx, plan, file, false).await {
                    Ok(()) => ctx.check_reserve().await,
                    failed => failed,
                }
            }
        };
        if let Err(failure) = result {
            stop.cancel();
            first_failure.get_or_insert(failure);
        }
    }
    let saved = checkpoint(ctx, plan, file, true).await;
    match first_failure {
        Some(failure) => Err(failure),
        None => saved,
    }
}

/// Order matters: take the claims, sync the bytes, then write the claims.
async fn checkpoint(ctx: &JobContext, plan: &Arc<Plan>, file: &Arc<File>, last: bool) -> Result<(), Fail> {
    let (dir, progress, file) = (ctx.dir.clone(), plan.progress(), file.clone());
    blocking(move || {
        file.sync_data()?;
        if last { dir.save_final_progress(&progress) } else { store::save(&dir.progress(), &progress) }
    })
    .await??;
    Ok(())
}

/// Collects received bytes and writes them in larger pieces. Only written bytes are claimed.
struct ChunkWriter<'a> {
    ctx: &'a JobContext,
    plan: &'a Plan,
    file: &'a Arc<File>,
    index: usize,
    offset: u64,
    buffer: BytesMut,
}

impl ChunkWriter<'_> {
    async fn push(&mut self, bytes: &[u8]) -> Result<(), Fail> {
        self.buffer.extend_from_slice(bytes);
        if self.buffer.len() >= WRITE_BUFFER { self.flush().await } else { Ok(()) }
    }

    async fn flush(&mut self) -> Result<(), Fail> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        let (bytes, file, offset) = (self.buffer.split().freeze(), self.file.clone(), self.offset);
        let len = bytes.len() as u64;
        blocking(move || store::write_at(&file, &bytes, offset)).await??;
        self.offset += len;
        self.plan.done[self.index].fetch_add(len, Ordering::Release);
        self.ctx.live.downloaded.fetch_add(len, Ordering::Relaxed);
        Ok(())
    }
}

async fn fetch_chunk(ctx: &JobContext, plan: &Plan, file: &Arc<File>, index: usize, stop: &CancellationToken) -> Result<(), Fail> {
    let mut backoff = ctx.backoff();
    loop {
        let (start, end) = plan.missing(index);
        if start >= end {
            return Ok(());
        }
        let Err(fail) = fetch_range(ctx, plan, file, index, (start, end), stop).await else { continue };
        if plan.missing(index).0 > start {
            backoff.attempts = 0;
        }
        ctx.wait(&mut backoff, fail, stop).await?;
    }
}

async fn fetch_range(
    ctx: &JobContext,
    plan: &Plan,
    file: &Arc<File>,
    index: usize,
    (start, end): (u64, u64),
    stop: &CancellationToken,
) -> Result<(), Fail> {
    let mut response = ctx.get(&ctx.spec.media_path, Some((start, end)), stop).await?;
    check_media_type(&response.headers)?;
    if response.status != 206 {
        return Err(Fail::RangeIgnored);
    }
    // A server may send less than asked for, but never from another position.
    let total = match content_range(&response.headers) {
        Some((got, _, total)) if got == start => total,
        _ => return fatal(ErrorKind::BadResponse, "the server sent a different range than requested"),
    };
    plan.check_identity(&Remote::new(&response.headers, Some(total), true))?;

    let _receiving = CountGuard::new(&ctx.live.receiving);
    let mut writer = ChunkWriter { ctx, plan, file, index, offset: start, buffer: BytesMut::new() };
    let mut left = end - start;
    let received = loop {
        match ctx.next(&mut response.body, stop).await {
            Ok(Some(bytes)) => {
                let take = bytes.len().min(usize::try_from(left).unwrap_or(usize::MAX));
                writer.push(&bytes[..take]).await?;
                left -= take as u64;
                if left == 0 {
                    // Read the end of the body as well, so that the connection can be reused.
                    let _ = ctx.next(&mut response.body, stop).await;
                    break Ok(());
                }
            }
            Ok(None) => break Err(Fail::Retry(Error::new(ErrorKind::Network, "the connection closed early"), None)),
            Err(fail) => break Err(fail),
        }
    };
    // Keep what arrived, also when paused or disconnected.
    writer.flush().await?;
    received
}

/// Without Range support: read from the start, skip what is already saved, fill the gaps.
async fn fetch_whole(ctx: &JobContext, plan: &Plan, file: &Arc<File>, stop: &CancellationToken) -> Result<(), Fail> {
    let mut backoff = ctx.backoff();
    loop {
        let before = plan.downloaded();
        if before >= plan.total {
            return Ok(());
        }
        let Err(fail) = fetch_whole_once(ctx, plan, file, stop).await else { continue };
        if plan.downloaded() > before {
            backoff.attempts = 0;
        }
        ctx.wait(&mut backoff, fail, stop).await?;
    }
}

async fn fetch_whole_once(ctx: &JobContext, plan: &Plan, file: &Arc<File>, stop: &CancellationToken) -> Result<(), Fail> {
    let mut response = ctx.get(&ctx.spec.media_path, None, stop).await?;
    check_media_type(&response.headers)?;
    if response.status != 200 {
        return fatal(ErrorKind::BadResponse, format!("unexpected HTTP {}", response.status));
    }
    plan.check_identity(&Remote::new(&response.headers, content_length(&response.headers), false))?;

    let _receiving = CountGuard::new(&ctx.live.receiving);
    let mut position = 0;
    // Received but not yet used; may reach into the next chunk.
    let mut rest = Bytes::new();
    for index in 0..plan.done.len() {
        let (missing, end) = plan.missing(index);
        let mut writer = ChunkWriter { ctx, plan, file, index, offset: missing, buffer: BytesMut::new() };
        let received = loop {
            if position == end {
                break Ok(());
            }
            if rest.is_empty() {
                match ctx.next(&mut response.body, stop).await {
                    Ok(Some(bytes)) => rest = bytes,
                    Ok(None) => break Err(Fail::Retry(Error::new(ErrorKind::Network, "the connection closed early"), None)),
                    Err(fail) => break Err(fail),
                }
            }
            let saved = position < missing;
            let boundary = if saved { missing } else { end };
            let take = rest.len().min(usize::try_from(boundary - position).unwrap_or(usize::MAX));
            let piece = rest.split_to(take);
            if !saved {
                writer.push(&piece).await?;
            }
            position += take as u64;
        };
        writer.flush().await?;
        received?;
    }
    Ok(())
}

/// Neither size nor ranges (e.g. a live conversion): nothing to resume from, every attempt starts over.
async fn download_unsized(ctx: &Arc<JobContext>) -> Result<(), Fail> {
    ctx.live.set_phase(Phase::Downloading);
    ctx.live.total.store(0, Ordering::Relaxed);
    ctx.check_space(ctx.spec.expected_size.unwrap_or(0)).await?;
    let mut backoff = ctx.backoff();
    let (total, headers) = loop {
        match download_unsized_once(ctx).await {
            Ok(result) => break result,
            Err(fail) => ctx.wait(&mut backoff, fail, &ctx.cancel).await?,
        }
    };
    if total == 0 {
        return fatal(ErrorKind::BadResponse, "the file on the server is empty");
    }
    if let Some(expected) = ctx.spec.expected_size.filter(|e| *e != total) {
        return fatal(ErrorKind::SizeMismatch, format!("expected {expected} bytes, received {total}"));
    }
    ctx.live.total.store(total, Ordering::Relaxed);
    ctx.live.set_phase(Phase::Verifying);
    let remote = Remote::new(&headers, None, false);
    let progress = Progress {
        source: ctx.spec.media_path.clone(),
        total,
        chunk_size: total,
        done: vec![total],
        etag: remote.etag,
        last_modified: remote.last_modified,
    };
    finish_media(ctx, total, progress).await
}

async fn download_unsized_once(ctx: &JobContext) -> Result<(u64, HeaderMap), Fail> {
    let mut response = ctx.get(&ctx.spec.media_path, None, &ctx.cancel).await?;
    check_media_type(&response.headers)?;
    ctx.live.downloaded.store(0, Ordering::Relaxed);
    let part = ctx.dir.part();
    let file = Arc::new(blocking(move || File::create(part)).await??);
    let _receiving = CountGuard::new(&ctx.live.receiving);
    let (mut total, mut buffer, mut since_check) = (0, BytesMut::new(), 0);
    loop {
        let bytes = ctx.next(&mut response.body, &ctx.cancel).await?;
        buffer.extend_from_slice(bytes.as_deref().unwrap_or_default());
        if buffer.len() >= WRITE_BUFFER || bytes.is_none() {
            let (piece, file, offset) = (buffer.split().freeze(), file.clone(), total);
            total += piece.len() as u64;
            since_check += piece.len();
            blocking(move || store::write_at(&file, &piece, offset)).await??;
            ctx.live.downloaded.store(total, Ordering::Relaxed);
        }
        if bytes.is_none() {
            return Ok((total, response.headers));
        }
        if since_check >= 64 << 20 {
            since_check = 0;
            ctx.check_reserve().await?;
        }
    }
}

/// Integrity check, then the switch from partial to final name.
async fn finish_media(ctx: &JobContext, total: u64, progress: Progress) -> Result<(), Fail> {
    let (dir, spec) = (ctx.dir.clone(), ctx.spec.clone());
    blocking(move || {
        let file = File::options().write(true).open(dir.part())?;
        file.sync_all()?;
        let len = file.metadata()?.len();
        if len != total || !progress.is_complete() {
            let message = format!("the finished file has {len} bytes ({} written) instead of {total}", progress.downloaded());
            return Err(Error::new(ErrorKind::SizeMismatch, message));
        }
        store::save(&dir.progress(), &progress)?;
        let target = dir.file(&spec.file_name);
        fs::rename(dir.part(), &target)?;
        store::sync_parent(&target);
        store::remove_if_present(&dir.reserve())?;
        Ok(())
    })
    .await??;
    Ok(())
}

// ---- subtitles

/// A subtitle that cannot be fetched is reported on its own and does not fail the download.
async fn download_subtitles(ctx: &JobContext) -> Result<(), Fail> {
    for (index, subtitle) in ctx.spec.subtitles.iter().enumerate() {
        if lock(&ctx.live.detail).subtitles.get(index) == Some(&SubtitleStatus::Done) {
            continue;
        }
        let mut backoff = Backoff { attempts: 0, max: SUBTITLE_RETRIES.min(ctx.engine.config.max_retries) };
        let status = loop {
            let fail = match download_subtitle(ctx, subtitle).await {
                Ok(()) => break SubtitleStatus::Done,
                Err(fail) => fail,
            };
            match ctx.wait(&mut backoff, fail, &ctx.cancel).await {
                Ok(()) => {}
                Err(Fail::Fatal(error) | Fail::Retry(error, _)) => {
                    log::warn!("download {}: subtitle {} failed: {error}", ctx.spec.id, subtitle.key);
                    break SubtitleStatus::Failed { error };
                }
                Err(other) => return Err(other),
            }
        };
        if let Some(slot) = lock(&ctx.live.detail).subtitles.get_mut(index) {
            *slot = status;
        }
    }
    Ok(())
}

async fn download_subtitle(ctx: &JobContext, subtitle: &SubtitleSpec) -> Result<(), Fail> {
    let mut response = ctx.get(&subtitle.path, None, &ctx.cancel).await?;
    check_media_type(&response.headers)?;
    let expected = content_length(&response.headers);
    let mut content = BytesMut::new();
    while let Some(bytes) = ctx.next(&mut response.body, &ctx.cancel).await? {
        content.extend_from_slice(&bytes);
        if content.len() > MAX_SUBTITLE {
            return fatal(ErrorKind::BadResponse, "the subtitle file is implausibly large");
        }
    }
    if content.is_empty() || expected.is_some_and(|e| e != content.len() as u64) {
        return Err(Fail::Retry(Error::new(ErrorKind::BadResponse, "the subtitle file is empty or incomplete"), None));
    }
    let (tmp, target) = (ctx.dir.0.join("subtitle.tmp"), ctx.dir.file(&subtitle.file_name));
    blocking(move || {
        store::write_synced(&tmp, &content)?;
        fs::rename(&tmp, &target)?;
        store::sync_parent(&target);
        Ok::<_, io::Error>(())
    })
    .await??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_range_is_parsed_strictly() {
        let parse = |v: &str| {
            let mut h = HeaderMap::new();
            h.insert(header::CONTENT_RANGE, HeaderValue::from_str(v).unwrap());
            content_range(&h)
        };
        assert_eq!(parse("bytes 0-9/100"), Some((0, 9, 100)));
        for bad in ["bytes 0-9/*", "bytes */100", "bytes 9-0/100", "bytes 0-100/100", "0-9/100"] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }
}
