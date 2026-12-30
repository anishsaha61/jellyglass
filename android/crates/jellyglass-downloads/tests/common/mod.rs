//! A small HTTP server whose misbehaviour can be changed while it runs.
#![allow(dead_code)]

use std::{
    path::Path,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use jellyglass_downloads::{
    Config, DownloadEngine, DownloadSpec, ErrorKind, ServerConfig, Snapshot, Status,
    http::{ReqwestTransport, Transport},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::TcpListener,
    runtime::Runtime,
};

pub const TOKEN: &str = "s3cr3t+t0ken/value";
pub const TOKEN_ENCODED: &str = "s3cr3t%2Bt0ken%2Fvalue";

#[derive(Clone)]
pub struct Behaviour {
    pub body: Arc<Vec<u8>>,
    pub ranges: bool,
    pub content_length: bool,
    pub last_modified: String,
    pub content_type: String,
    pub token: String,
    /// Answer every request with this status.
    pub status: Option<u16>,
    /// The next `n` requests get a 503.
    pub fail_next: usize,
    /// Close each connection after this many body bytes.
    pub drop_after: Option<usize>,
    /// Stop sending (without closing) after this many body bytes.
    pub stall_after: Option<usize>,
    /// Wait before answering.
    pub delay: Duration,
    /// Pause after each 16 KiB.
    pub throttle: Duration,
    pub subtitle: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct Log {
    /// `(path and query, range)` of media requests.
    pub requests: Vec<(String, Option<String>)>,
    pub authorization: Vec<Option<String>>,
}

pub struct Shared {
    behaviour: Mutex<Behaviour>,
    log: Mutex<Log>,
    pub sent: AtomicU64,
    open: AtomicU64,
    pub max_open: AtomicU64,
}

pub struct TestServer {
    pub url: String,
    pub shared: Arc<Shared>,
    runtime: Option<Runtime>,
}

pub fn content(len: usize) -> Vec<u8> {
    let mut x = 0x9E37_79B9_7F4A_7C15_u64;
    let mut out = Vec::with_capacity(len + 8);
    while out.len() < len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        out.extend_from_slice(&x.to_le_bytes());
    }
    out.truncate(len);
    out
}

impl TestServer {
    pub fn start(len: usize) -> Self {
        Self::start_with(len, None)
    }

    pub fn start_with(len: usize, tls: Option<tokio_rustls::TlsAcceptor>) -> Self {
        let shared = Arc::new(Shared {
            behaviour: Mutex::new(Behaviour {
                body: Arc::new(content(len)),
                ranges: true,
                content_length: true,
                last_modified: "Mon, 01 Dec 2025 10:00:00 GMT".into(),
                content_type: "video/x-matroska".into(),
                token: TOKEN.into(),
                status: None,
                fail_next: 0,
                drop_after: None,
                stall_after: None,
                delay: Duration::ZERO,
                throttle: Duration::ZERO,
                subtitle: Some(b"1\n00:00:01,000 --> 00:00:02,000\nHello\n".to_vec()),
            }),
            log: Mutex::default(),
            sent: AtomicU64::new(0),
            open: AtomicU64::new(0),
            max_open: AtomicU64::new(0),
        });
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let scheme = if tls.is_some() { "https" } else { "http" };
        let url = format!("{scheme}://localhost:{}", listener.local_addr().unwrap().port());
        let state = shared.clone();
        runtime.spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let (state, tls) = (state.clone(), tls.clone());
                tokio::spawn(async move {
                    match tls {
                        Some(tls) => {
                            if let Ok(socket) = tls.accept(socket).await {
                                serve(socket, state).await;
                            }
                        }
                        None => serve(socket, state).await,
                    }
                });
            }
        });
        Self { url, shared, runtime: Some(runtime) }
    }

    pub fn set(&self, change: impl FnOnce(&mut Behaviour)) {
        change(&mut self.shared.behaviour.lock().unwrap());
    }

    pub fn body(&self) -> Arc<Vec<u8>> {
        self.shared.behaviour.lock().unwrap().body.clone()
    }

    pub fn log(&self) -> MutexGuard<'_, Log> {
        self.shared.log.lock().unwrap()
    }

    pub fn sent(&self) -> u64 {
        self.shared.sent.load(Ordering::SeqCst)
    }

    /// Bytes sent once transfers the client has abandoned are really over.
    pub fn settled(&self) -> u64 {
        wait_until("connections closed", || self.shared.open.load(Ordering::SeqCst) == 0);
        self.sent()
    }

    pub fn config(&self) -> ServerConfig {
        ServerConfig::new("srv", &self.url, TOKEN)
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.runtime.take().unwrap().shutdown_background();
    }
}

async fn serve(mut socket: impl AsyncRead + AsyncWrite + Unpin, state: Arc<Shared>) {
    while let Some(request) = read_request(&mut socket).await {
        if !respond(&mut socket, &request, &state).await {
            return;
        }
    }
}

async fn read_request(socket: &mut (impl AsyncRead + Unpin)) -> Option<String> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(socket.read_u8().await.ok()?);
    }
    String::from_utf8(head).ok()
}

/// Returns whether the connection may be reused.
async fn respond(socket: &mut (impl AsyncWrite + Unpin), request: &str, state: &Shared) -> bool {
    let header = |name: &str| {
        let prefix = format!("{name}:");
        request.lines().find(|l| l.to_lowercase().starts_with(&prefix)).map(|l| l[prefix.len()..].trim().to_owned())
    };
    let path = request.split(' ').nth(1).unwrap().to_owned();
    let (range, authorization) = (header("range"), header("authorization"));
    let b = {
        let mut b = state.behaviour.lock().unwrap();
        let copy = b.clone();
        b.fail_next = b.fail_next.saturating_sub(1);
        copy
    };
    {
        let mut log = state.log.lock().unwrap();
        log.requests.push((path.clone(), range.clone()));
        log.authorization.push(authorization.clone());
    }
    tokio::time::sleep(b.delay).await;

    let encoded = b.token.replace('+', "%2B").replace('/', "%2F");
    let authorized = authorization.is_some_and(|a| a.contains(&format!("Token=\"{}\"", b.token)))
        || path.split(['?', '&']).any(|p| p == format!("ApiKey={encoded}"));
    let status = if b.fail_next > 0 { Some(503) } else { b.status };
    let status = status.or((!authorized).then_some(401));
    let subtitle = path.contains("/Subtitles/");
    let status = status.or((subtitle && b.subtitle.is_none()).then_some(404));
    if let Some(status) = status {
        let head = format!("HTTP/1.1 {status} X\r\nContent-Length: 0\r\n\r\n");
        return socket.write_all(head.as_bytes()).await.is_ok();
    }
    let body = if subtitle { Arc::new(b.subtitle.clone().unwrap()) } else { b.body.clone() };

    let mut head = String::new();
    let mut slice = &body[..];
    match range.filter(|_| b.ranges && !subtitle) {
        Some(range) => {
            let (start, end) = range.strip_prefix("bytes=").unwrap().split_once('-').unwrap();
            let start: usize = start.parse().unwrap();
            let end = end.parse::<usize>().unwrap().min(body.len() - 1);
            slice = &body[start..=end];
            head += &format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{}\r\n", body.len());
        }
        None => head += "HTTP/1.1 200 OK\r\n",
    }
    let chunked = !b.content_length && !subtitle;
    if chunked {
        head += "Transfer-Encoding: chunked\r\n";
    } else {
        head += &format!("Content-Length: {}\r\n", slice.len());
    }
    head += &format!("Last-Modified: {}\r\nContent-Type: {}\r\n\r\n", b.last_modified, if subtitle { "text/plain" } else { &b.content_type });
    if socket.write_all(head.as_bytes()).await.is_err() {
        return false;
    }

    let open = state.open.fetch_add(1, Ordering::SeqCst) + 1;
    if slice.len() > 1 && !subtitle {
        state.max_open.fetch_max(open, Ordering::SeqCst);
    }
    let reusable = send(socket, slice, &b, chunked, state).await;
    state.open.fetch_sub(1, Ordering::SeqCst);
    reusable
}

async fn send(socket: &mut (impl AsyncWrite + Unpin), slice: &[u8], b: &Behaviour, chunked: bool, state: &Shared) -> bool {
    let mut sent = 0;
    for piece in slice.chunks(16 << 10) {
        // The one-byte probe is never cut, so that these faults hit the transfer itself.
        if slice.len() > 1 {
            let limit = b.drop_after.or(b.stall_after).unwrap_or(usize::MAX);
            if sent + piece.len() > limit {
                let _ = socket.write_all(&piece[..limit - sent]).await;
                let _ = socket.flush().await;
                if b.stall_after.is_some() {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
                return false;
            }
        }
        let framed = if chunked {
            [format!("{:x}\r\n", piece.len()).as_bytes(), piece, b"\r\n"].concat()
        } else {
            piece.to_vec()
        };
        if socket.write_all(&framed).await.is_err() {
            return false;
        }
        sent += piece.len();
        state.sent.fetch_add(piece.len() as u64, Ordering::SeqCst);
        if !b.throttle.is_zero() {
            let _ = socket.flush().await;
            tokio::time::sleep(b.throttle).await;
        }
    }
    if chunked && socket.write_all(b"0\r\n\r\n").await.is_err() {
        return false;
    }
    socket.flush().await.is_ok()
}

pub fn config(root: &Path) -> Config {
    Config {
        chunk_size: 256 << 10,
        checkpoint_interval: Duration::from_millis(50),
        progress_interval: Duration::from_millis(50),
        stall_timeout: Duration::from_millis(1000),
        max_retries: 4,
        retry_base: Duration::from_millis(10),
        retry_max: Duration::from_millis(50),
        min_free_space: 0,
        ..Config::new(root)
    }
}

/// Trusts only the given CAs.
pub fn transport(cas: &[rustls::pki_types::CertificateDer<'static>]) -> Arc<dyn Transport> {
    let mut roots = rustls::RootCertStore::empty();
    for ca in cas {
        roots.add(ca.clone()).unwrap();
    }
    let config = rustls::ClientConfig::builder_with_provider(crypto())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    Arc::new(ReqwestTransport::with_rustls_config(config).unwrap())
}

#[allow(deprecated)] // ring is the workspace's provider: it cross-compiles with just the NDK
pub fn crypto() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

pub fn open(config: Config) -> DownloadEngine {
    DownloadEngine::open(config, transport(&[])).unwrap()
}

/// An engine that already knows the server.
pub fn connect(root: &Path, server: &TestServer) -> DownloadEngine {
    let engine = open(config(root));
    engine.set_server(server.config());
    engine
}

pub fn spec(id: &str) -> DownloadSpec {
    DownloadSpec { id: id.into(), ..DownloadSpec::jellyfin_video("srv", "item", "source", "mkv", "Film") }
}

pub fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < Duration::from_secs(60), "timed out waiting for: {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

pub fn wait_status(engine: &DownloadEngine, id: &str, status: Status) -> Snapshot {
    let mut last = None;
    let start = Instant::now();
    loop {
        let now = engine.snapshot(id);
        if let Some(s) = now.as_ref().filter(|s| s.status == status) {
            return s.clone();
        }
        last = now.or(last);
        assert!(start.elapsed() < Duration::from_secs(60), "waiting for {status:?}, but: {last:?}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

pub fn wait_error(engine: &DownloadEngine, id: &str) -> ErrorKind {
    wait_status(engine, id, Status::Failed).error.unwrap().kind
}

/// Completed, and byte for byte what the server has.
pub fn assert_complete(engine: &DownloadEngine, id: &str, server: &TestServer) -> Snapshot {
    let snapshot = wait_status(engine, id, Status::Completed);
    let saved = std::fs::read(snapshot.media_path.as_ref().unwrap()).unwrap();
    assert!(saved == **server.body(), "content differs");
    assert_eq!(snapshot.downloaded, saved.len() as u64);
    snapshot
}
