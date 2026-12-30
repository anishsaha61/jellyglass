//! Durable state: checksummed records replaced atomically, with the previous version kept as a fallback.

use std::{
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::{DownloadSpec, Error, Status, SubtitleStatus};

const MAGIC: &str = "JGDL1";
/// Several times the largest progress record (4096 chunks).
const RESERVE: usize = 256 << 10;

/// `job.json`
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct JobRecord {
    pub spec: DownloadSpec,
    /// `Running` is never stored; a job that was running when the process died is `Queued`.
    pub status: Status,
    pub error: Option<Error>,
    pub seq: u64,
    pub added_at_ms: u64,
    pub subtitles: Vec<SubtitleStatus>,
}

/// `progress.json`. Every byte it claims was synced to the media file before the record was written.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Progress {
    /// The spec's media path, so that saved bytes are never mixed with another file.
    pub source: String,
    pub total: u64,
    pub chunk_size: u64,
    /// Contiguous bytes present from the start of each chunk.
    pub done: Vec<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

impl Progress {
    pub fn downloaded(&self) -> u64 {
        self.done.iter().sum()
    }

    pub fn is_complete(&self) -> bool {
        self.downloaded() == self.total
    }

    pub fn chunk_len(total: u64, chunk_size: u64, index: usize) -> u64 {
        chunk_size.min(total - index as u64 * chunk_size)
    }

    fn is_consistent(&self) -> bool {
        self.total > 0
            && self.chunk_size > 0
            && self.done.len() as u64 == self.total.div_ceil(self.chunk_size)
            && self.done.iter().enumerate().all(|(i, d)| *d <= Self::chunk_len(self.total, self.chunk_size, i))
    }

    /// Drops claims about bytes beyond the end of the actual file.
    fn clamp_to(&mut self, file_len: u64) {
        for (i, done) in self.done.iter_mut().enumerate() {
            *done = (*done).min(file_len.saturating_sub(i as u64 * self.chunk_size));
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct JobDir(pub PathBuf);

impl JobDir {
    pub fn record(&self) -> PathBuf {
        self.0.join("job.json")
    }
    pub fn progress(&self) -> PathBuf {
        self.0.join("progress.json")
    }
    pub fn part(&self) -> PathBuf {
        self.0.join("media.part")
    }
    /// Space set aside so that progress can still be recorded when the disk is completely full.
    pub fn reserve(&self) -> PathBuf {
        self.0.join("reserve")
    }
    pub fn files(&self) -> PathBuf {
        self.0.join("files")
    }
    pub fn file(&self, name: &str) -> PathBuf {
        self.files().join(name)
    }

    pub fn media_is_complete(&self, spec: &DownloadSpec, progress: Option<&Progress>) -> bool {
        progress.is_some_and(|p| {
            p.is_complete() && fs::metadata(self.file(&spec.file_name)).is_ok_and(|m| m.is_file() && m.len() == p.total)
        })
    }

    pub fn create_reserve(&self) -> io::Result<()> {
        if file_len(&self.reserve())? == Some(RESERVE as u64) { Ok(()) } else { write_synced(&self.reserve(), &[0x55; RESERVE]) }
    }

    /// The final record of a run: may use the reserve, because nothing else is writing any more.
    pub fn save_final_progress(&self, progress: &Progress) -> io::Result<()> {
        match save(&self.progress(), progress) {
            Err(e) if Error::from(io::Error::from(e.kind())).kind == crate::ErrorKind::DiskFull => {
                remove_if_present(&self.reserve())?;
                save(&self.progress(), progress)
            }
            other => other,
        }
    }

    /// Reads the saved progress and reconciles it with the bytes really on disk. Changes nothing on disk.
    pub fn load_progress(&self, spec: &DownloadSpec) -> io::Result<Option<Progress>> {
        let Some(mut progress) = load::<Progress>(&self.progress())?.filter(|p| p.is_consistent() && p.source == spec.media_path) else {
            return Ok(None);
        };
        let len = match file_len(&self.part())? {
            Some(len) => len,
            None => file_len(&self.file(&spec.file_name))?.unwrap_or(0),
        };
        progress.clamp_to(len);
        Ok(Some(progress))
    }

    /// Forgets the media. Claims go first, so that an interruption never leaves claims without bytes.
    pub fn discard_media(&self, spec: &DownloadSpec) -> io::Result<()> {
        for path in [self.progress(), backup(&self.progress()), self.part(), self.file(&spec.file_name)] {
            remove_if_present(&path)?;
        }
        Ok(())
    }
}

fn file_len(path: &Path) -> io::Result<Option<u64>> {
    match fs::metadata(path) {
        Ok(m) => Ok(Some(m.len())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub(crate) fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn backup(path: &Path) -> PathBuf {
    with_suffix(path, ".bak")
}

/// Atomic replace: after a crash at any point, `load` finds the new or the previous record.
pub(crate) fn save<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let body = serde_json::to_vec(value)?;
    let mut bytes = format!("{MAGIC} {:08x}\n", crc32fast::hash(&body)).into_bytes();
    bytes.extend_from_slice(&body);
    let tmp = with_suffix(path, ".tmp");
    if let Err(e) = write_synced(&tmp, &bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    match fs::rename(path, backup(path)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    fs::rename(&tmp, path)?;
    sync_parent(path);
    Ok(())
}

/// `Ok(None)` when there is no usable record. I/O errors are reported, so they are never mistaken for "no data".
pub(crate) fn load<T: DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    for candidate in [path.to_owned(), backup(path)] {
        let bytes = match fs::read(&candidate) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if let Some(value) = decode(&bytes) {
            return Ok(Some(value));
        }
        log::warn!("unreadable state file {}", candidate.display());
    }
    Ok(None)
}

fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Option<T> {
    let split = bytes.iter().position(|b| *b == b'\n')?;
    let (header, body) = (std::str::from_utf8(&bytes[..split]).ok()?, &bytes[split + 1..]);
    let crc = u32::from_str_radix(header.strip_prefix(MAGIC)?.trim(), 16).ok()?;
    if crc != crc32fast::hash(body) {
        return None;
    }
    serde_json::from_slice(body).ok()
}

pub(crate) fn write_synced(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = File::create(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Makes renames durable. Best effort: some Android storage layers refuse to sync a directory.
pub(crate) fn sync_parent(path: &Path) {
    if let Some(Err(e)) = path.parent().map(|p| File::open(p).and_then(|d| d.sync_all())) {
        log::debug!("directory sync not supported: {e}");
    }
}

#[cfg(unix)]
pub(crate) fn write_at(file: &File, bytes: &[u8], offset: u64) -> io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(file, bytes, offset)
}

#[cfg(windows)]
pub(crate) fn write_at(file: &File, mut bytes: &[u8], mut offset: u64) -> io::Result<()> {
    while !bytes.is_empty() {
        let n = std::os::windows::fs::FileExt::seek_write(file, bytes, offset)?;
        if n == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn free_space(path: &Path) -> io::Result<u64> {
    let s = rustix::fs::statvfs(path)?;
    Ok(s.f_bavail.saturating_mul(s.f_frsize))
}

#[cfg(not(unix))]
pub(crate) fn free_space(_: &Path) -> io::Result<u64> {
    Ok(u64::MAX)
}

/// Exclusive for the life of the returned file; released by the OS if the process dies.
pub(crate) fn lock_root(root: &Path) -> Result<File, Error> {
    let file = File::options().create(true).truncate(false).write(true).open(root.join(".lock"))?;
    #[cfg(unix)]
    match rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
        Err(rustix::io::Errno::WOULDBLOCK) => {
            return Err(Error::new(crate::ErrorKind::Locked, "another download engine uses this directory"));
        }
        Err(e) => log::warn!("file locking not supported: {e}"),
        Ok(()) => {}
    }
    Ok(file)
}

pub(crate) fn unlock_root(file: &File) {
    #[cfg(unix)]
    if let Err(e) = rustix::fs::flock(file, rustix::fs::FlockOperation::Unlock) {
        log::debug!("cannot unlock: {e}");
    }
    #[cfg(not(unix))]
    let _ = file;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn falls_back_to_the_previous_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.json");
        assert_eq!(load::<u32>(&path).unwrap(), None);
        save(&path, &1).unwrap();
        save(&path, &2).unwrap();
        assert_eq!(load(&path).unwrap(), Some(2));

        // One flipped bit, still valid JSON.
        let mut bytes = fs::read(&path).unwrap();
        *bytes.last_mut().unwrap() = b'3';
        fs::write(&path, &bytes).unwrap();
        assert_eq!(load(&path).unwrap(), Some(1));

        // Killed between the two renames.
        fs::remove_file(&path).unwrap();
        assert_eq!(load(&path).unwrap(), Some(1));
        fs::write(backup(&path), b"").unwrap();
        assert_eq!(load::<u32>(&path).unwrap(), None);
        save(&path, &4).unwrap();
        assert_eq!(load(&path).unwrap(), Some(4));
    }

    #[test]
    fn claims_are_limited_to_the_file() {
        let mut p = Progress { source: String::new(), total: 25, chunk_size: 10, done: vec![10, 7, 5], etag: None, last_modified: None };
        assert!(p.is_consistent());
        p.clamp_to(14);
        assert_eq!(p.done, [10, 4, 0]);
        p.done[2] = 6;
        assert!(!p.is_consistent());
    }
}
