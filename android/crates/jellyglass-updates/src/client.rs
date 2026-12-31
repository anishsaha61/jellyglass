//! Talks to GitHub: anonymous, https only, and to no other host.

use crate::{
    error::{Error, ErrorKind},
    release::{checksum, newest, parse, Release},
    Package,
};
use ring::digest::{Context, SHA256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use url::Url;

pub const REPOSITORY: &str = "anishsaha61/jellyglass";
const PER_PAGE: usize = 100;
const PAGES: usize = 3;
const REDIRECTS: usize = 5;
const TIMEOUT: Duration = Duration::from_secs(30);
/// The file comes in parts: each has its own time limit, and what is there is never lost.
const PART: u64 = 2 << 20;
const PART_TIMEOUT: Duration = Duration::from_secs(90);
/// Parts that fail one after the other.
const ATTEMPTS: u32 = 4;
/// Failed parts in one download, so that it ends even if each gets a little further.
const RETRIES: u32 = 30;

/// Where releases come from.
#[derive(Debug, Clone)]
pub struct Source {
    api: Url,
    /// For tests: only this server, instead of GitHub.
    only: Option<url::Origin>,
}

impl Source {
    pub fn github() -> Self {
        Self { api: Url::parse("https://api.github.com").expect("constant"), only: None }
    }

    /// A server that answers like GitHub's API. For tests: no released build has a way to set it.
    pub fn test(base: &str) -> Option<Self> {
        let api = Url::parse(base).ok()?;
        Some(Self { only: Some(api.origin()), api })
    }

    fn allows(&self, url: &Url) -> bool {
        if let Some(only) = &self.only {
            return url.origin() == *only;
        }
        let host = url.host_str().unwrap_or_default();
        let github = matches!(host, "github.com" | "api.github.com") || host.ends_with(".githubusercontent.com");
        url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && url.password().is_none() && github
    }
}

pub struct Client {
    source: Source,
    http: ureq::Agent,
    /// Before the first retry of a part; doubles each time.
    pause: Duration,
}

type Answer = ureq::http::Response<ureq::Body>;

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn header<'a>(r: &'a Answer, name: &str) -> Option<&'a str> {
    r.headers().get(name)?.to_str().ok()
}

/// "bytes 0-99/1234" as (0, 1234).
fn content_range(r: &Answer) -> Option<(u64, u64)> {
    let (range, total) = header(r, "content-range")?.strip_prefix("bytes ")?.split_once('/')?;
    Some((range.split_once('-')?.0.parse().ok()?, total.parse().ok()?))
}

fn hash(path: &Path) -> Result<String, Error> {
    let (mut file, mut sum, mut buf) = (File::open(path)?, Context::new(&SHA256), vec![0; 1 << 16]);
    loop {
        match file.read(&mut buf)? {
            0 => break,
            n => sum.update(&buf[..n]),
        }
    }
    Ok(sum.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect())
}

impl Client {
    pub fn new(source: Source) -> Self {
        // GitHub wants a name. It says nothing about the phone or its user.
        let pause = if source.only.is_some() { Duration::from_millis(50) } else { Duration::from_secs(1) };
        Self { source, http: jellyglass_core::http::agent("Jellyglass-Android", None), pause }
    }

    /// Follows redirects itself, to look at each address first.
    fn get(&self, url: &str, range: Option<(u64, u64)>, timeout: Duration) -> Result<(Url, Answer), Error> {
        let mut url = Url::parse(url).map_err(|e| Error::new(ErrorKind::BadRelease, e.to_string()))?;
        for _ in 0..=REDIRECTS {
            if !self.source.allows(&url) {
                return Err(Error::new(ErrorKind::BadRelease, format!("not an address of GitHub: {}", url.origin().ascii_serialization())));
            }
            let mut req = self.http.get(url.as_str()).config().max_redirects(0).max_redirects_will_error(false).http_status_as_error(false).timeout_global(Some(timeout)).timeout_recv_body(Some(timeout)).build();
            if url.host_str() == self.source.api.host_str() {
                req = req.header("Accept", "application/vnd.github+json").header("X-GitHub-Api-Version", "2022-11-28");
            }
            if let Some((from, to)) = range {
                // Compressed parts could not be put together.
                req = req.header("Range", format!("bytes={from}-{to}")).header("Accept-Encoding", "identity");
            }
            let res = req.call().map_err(Error::transport)?;
            if !res.status().is_redirection() {
                return Ok((url, res));
            }
            let to = header(&res, "location").and_then(|l| url.join(l).ok());
            url = to.ok_or_else(|| Error::new(ErrorKind::Server, "a redirect to nowhere"))?;
        }
        Err(Error::new(ErrorKind::Server, "too many redirects"))
    }

    fn refused(r: &Answer) -> Error {
        let number = |name| header(r, name).and_then(|v| v.parse::<i64>().ok());
        let status = r.status().as_u16();
        let wait = number("retry-after").map(|s| now() + s * 1000);
        let used_up = number("x-ratelimit-remaining") == Some(0);
        if status == 429 || (status == 403 && (used_up || wait.is_some())) {
            let reset = number("x-ratelimit-reset").filter(|_| used_up).map(|s| s * 1000);
            return Error { retry_at: wait.max(reset), ..Error::new(ErrorKind::RateLimited, format!("status {status}")) };
        }
        Error::new(ErrorKind::Server, format!("status {status}"))
    }

    fn text(&self, url: &str, limit: u64) -> Result<String, Error> {
        let (_, mut res) = self.get(url, None, TIMEOUT)?;
        if !res.status().is_success() {
            return Err(Self::refused(&res));
        }
        res.body_mut().with_config().limit(limit).read_to_string().map_err(Error::transport)
    }

    /// The newest release that updates `installed`.
    pub fn latest(&self, installed: &Package) -> Result<Option<Release>, Error> {
        let base = self.source.api.as_str().trim_end_matches('/');
        let mut found = Vec::new();
        for page in 1..=PAGES {
            let text = self.text(&format!("{base}/repos/{REPOSITORY}/releases?per_page={PER_PAGE}&page={page}"), 16 << 20)?;
            let list: Vec<serde_json::Value> = serde_json::from_str(&text).map_err(|e| Error::new(ErrorKind::BadRelease, e.to_string()))?;
            let last = list.len() < PER_PAGE;
            found.extend(parse(list));
            if last {
                break;
            }
        }
        Ok(newest(found, installed))
    }

    /// Name of the finished file of a version.
    pub fn file(dir: &Path, r: &Release) -> PathBuf {
        dir.join(format!("jellyglass-{}.apk", r.version))
    }

    fn part_file(dir: &Path, r: &Release) -> PathBuf {
        dir.join(format!("jellyglass-{}.apk.part", r.version))
    }

    /// Delete what earlier updates left behind, except for `keep`.
    pub fn clean(dir: &Path, keep: Option<&Release>) {
        let keep = keep.map(|r| [Self::file(dir, r), Self::part_file(dir, r)]);
        for f in fs::read_dir(dir).into_iter().flatten().flatten() {
            if !keep.as_ref().is_some_and(|k| k.contains(&f.path())) {
                let _ = fs::remove_file(f.path());
            }
        }
    }

    /// Fetch the APK, or the rest of it, and compare it with the published checksum. Returns the
    /// file and its SHA-256. `progress` gets the bytes that are there.
    pub fn download(&self, r: &Release, dir: &Path, cancel: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<(PathBuf, String), Error> {
        fs::create_dir_all(dir)?;
        Self::clean(dir, Some(r));
        let sum = checksum(&self.text(&r.checksum_url, 4096)?).ok_or_else(|| Error::new(ErrorKind::BadRelease, "unreadable checksum file"))?;
        if r.digest.as_ref().is_some_and(|d| *d != sum) {
            return Err(Error::new(ErrorKind::Checksum, "GitHub and the checksum file disagree"));
        }
        let (done, part) = (Self::file(dir, r), Self::part_file(dir, r));
        if done.exists() {
            if hash(&done)? == sum {
                progress(r.size);
                return Ok((done, sum));
            }
            fs::remove_file(&done)?;
        }
        let resumed = fs::metadata(&part).is_ok_and(|m| m.len() > 0);
        self.fetch(r, &part, cancel, progress)?;
        if hash(&part)? != sum {
            fs::remove_file(&part)?;
            if !resumed {
                return Err(Error::new(ErrorKind::Checksum, "the file differs from the published checksum"));
            }
            // Its beginning may be from an older file of that name.
            self.fetch(r, &part, cancel, progress)?;
            if hash(&part)? != sum {
                fs::remove_file(&part)?;
                return Err(Error::new(ErrorKind::Checksum, "the file differs from the published checksum, twice"));
            }
        }
        fs::rename(&part, &done)?;
        Ok((done, sum))
    }

    fn fetch(&self, r: &Release, path: &Path, cancel: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<(), Error> {
        let mut file = File::options().create(true).append(true).open(path)?;
        let mut at = file.metadata()?.len();
        if at > r.size {
            file.set_len(0)?;
            at = 0;
        }
        // Where the redirects lead, good for a while.
        let mut address: Option<Url> = None;
        let (mut failures, mut all) = (0, 0);
        progress(at);
        while at < r.size {
            let before = at;
            match self.part(r, &mut address, &mut file, &mut at, cancel, progress) {
                Ok(()) => failures = 0,
                Err(e) if matches!(e.kind, ErrorKind::Offline | ErrorKind::Server) => {
                    address = None;
                    failures = if at > before { 1 } else { failures + 1 };
                    all += 1;
                    if failures >= ATTEMPTS || all >= RETRIES {
                        return Err(e);
                    }
                    log::info!("update: part from {before} failed ({e}), trying again");
                    std::thread::sleep(self.pause * 2u32.pow(failures - 1));
                }
                Err(e) => return Err(e),
            }
        }
        file.sync_all()?;
        Ok(())
    }

    fn part(&self, r: &Release, address: &mut Option<Url>, file: &mut File, at: &mut u64, cancel: &AtomicBool, progress: &mut dyn FnMut(u64)) -> Result<(), Error> {
        let cancelled = || Error::new(ErrorKind::Cancelled, "cancelled");
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let end = (*at + PART).min(r.size);
        let from = address.as_ref().map_or(r.apk_url.as_str(), Url::as_str).to_owned();
        let (url, mut res) = self.get(&from, Some((*at, end - 1)), PART_TIMEOUT)?;
        let other = || Error::new(ErrorKind::BadRelease, "the file on the server has another size");
        // How much of this answer to take.
        let mut left = match res.status().as_u16() {
            206 => match content_range(&res) {
                Some((start, total)) if start == *at && total == r.size => end - *at,
                _ => return Err(other()),
            },
            // The whole file: this server does not know parts.
            200 => {
                file.set_len(0)?;
                *at = 0;
                r.size
            }
            416 => return Err(other()),
            _ => return Err(Self::refused(&res)),
        };
        *address = Some(url);
        let mut body = res.body_mut().as_reader();
        let mut buf = vec![0; 1 << 16];
        while left > 0 {
            if cancel.load(Ordering::Relaxed) {
                return Err(cancelled());
            }
            let want = left.min(buf.len() as u64) as usize;
            let n = body.read(&mut buf[..want]).map_err(Error::transport)?;
            if n == 0 {
                return Err(Error::new(ErrorKind::Offline, "the connection ended early"));
            }
            file.write_all(&buf[..n])?;
            *at += n as u64;
            left -= n as u64;
            progress(*at);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_and_nobody_else() {
        let s = Source::github();
        let ok = |u: &str| s.allows(&Url::parse(u).unwrap());
        assert!(ok("https://api.github.com/repos/a/b/releases"));
        assert!(ok("https://github.com/a/b/releases/download/t/jellyglass.apk"));
        assert!(ok("https://release-assets.githubusercontent.com/x?sig=1"));
        for bad in [
            "http://github.com/x",
            "https://github.com.evil.example/x",
            "https://evilgithubusercontent.com/x",
            "https://github.com@evil.example/x",
            "https://user@github.com/x",
            "https://github.com:8443/x",
            "https://gist.github.com/x",
        ] {
            assert!(!ok(bad), "{bad}");
        }
    }
}
