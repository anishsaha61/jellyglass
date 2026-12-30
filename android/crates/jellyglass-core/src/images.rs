//! Artwork URLs and the on-disk image cache.

use crate::{models::ImageRef, server_url::{build, encode}, Client, Error, Result};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, AtomicUsize, Ordering},
    time::SystemTime,
};

/// Server-side sizes. Using a few fixed widths keeps the cache hit rate high.
const BUCKETS: [u32; 7] = [160, 240, 360, 540, 800, 1280, 1920];

/// The size to ask for to fill `px` pixels.
pub fn bucket_width(px: f32) -> u32 {
    BUCKETS.into_iter().find(|b| *b as f32 >= px * 0.9).unwrap_or(1920)
}

pub fn url(base: &str, image: &ImageRef, width: u32) -> String {
    // JPEG has no transparency, which a logo is all about.
    let format = if image.kind == "Logo" { "Png" } else { "Jpg" };
    build(
        base,
        &format!("/Items/{}/Images/{}", encode(&image.item_id), image.kind),
        &[("maxWidth", width.to_string()), ("quality", "88".into()), ("format", format.into()), ("tag", image.tag.clone())],
    )
}

/// Files named by a hash of server + image + width. Oldest-used files go first when over budget.
pub struct DiskCache {
    dir: PathBuf,
    max_bytes: u64,
    writes: AtomicUsize,
    temp: AtomicU64,
}

impl DiskCache {
    pub fn new(dir: PathBuf, max_bytes: u64) -> Self {
        let _ = fs::create_dir_all(&dir);
        let cache = Self { dir, max_bytes, writes: AtomicUsize::new(1), temp: AtomicU64::new(0) };
        cache.trim();
        cache
    }

    fn path(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{:032x}", fnv128(key.as_bytes())))
    }

    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        let path = self.path(key);
        let bytes = fs::read(&path).ok()?;
        if let Ok(f) = fs::File::options().append(true).open(&path) {
            let _ = f.set_modified(SystemTime::now());
        }
        Some(bytes)
    }

    pub fn put(&self, key: &str, bytes: &[u8]) {
        // Write then rename, so that a killed app never leaves half an image behind.
        let tmp = self.dir.join(format!("tmp-{}-{}", std::process::id(), self.temp.fetch_add(1, Ordering::Relaxed)));
        if fs::write(&tmp, bytes).and_then(|_| fs::rename(&tmp, self.path(key))).is_err() {
            let _ = fs::remove_file(&tmp);
        }
        if self.writes.fetch_add(1, Ordering::Relaxed).is_multiple_of(200) {
            self.trim();
        }
    }

    pub fn remove(&self, key: &str) {
        let _ = fs::remove_file(self.path(key));
    }

    pub fn trim(&self) {
        let Ok(dir) = fs::read_dir(&self.dir) else { return };
        let mut files: Vec<_> = dir.flatten().filter_map(|e| e.metadata().ok().map(|m| (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len(), e.path()))).collect();
        let mut total: u64 = files.iter().map(|f| f.1).sum();
        if total <= self.max_bytes {
            return;
        }
        files.sort();
        for (_, len, path) in files {
            if total <= self.max_bytes * 4 / 5 {
                break;
            }
            if fs::remove_file(path).is_ok() {
                total -= len;
            }
        }
    }
}

fn fnv128(bytes: &[u8]) -> u128 {
    bytes.iter().fold(0x6c62272e07bb014262b821756295c58d, |h, b| (h ^ *b as u128).wrapping_mul(0x0000000001000000000000000000013B))
}

pub fn cache_key(base: &str, image: &ImageRef, width: u32) -> String {
    format!("{base}|{}|{}|{}|{width}", image.item_id, image.kind, image.tag)
}

/// From disk if possible, else from the server. Without the server any size will do, e.g. after the
/// screen was turned.
pub fn fetch(client: &Client, cache: &DiskCache, image: &ImageRef, width: u32) -> Result<Vec<u8>> {
    let base = client.base()?;
    let key = cache_key(base, image, width);
    if let Some(bytes) = cache.get(&key) {
        return Ok(bytes);
    }
    match client.get_bytes(&url(base, image, width)) {
        Ok(bytes) => {
            cache.put(&key, &bytes);
            Ok(bytes)
        }
        Err(e) => BUCKETS.iter().rev().find_map(|w| cache.get(&cache_key(base, image, *w))).ok_or(e),
    }
}

/// Pictures of downloaded items: one size, kept until nothing needs them any more.
pub struct Artwork {
    dir: PathBuf,
}

impl Artwork {
    const WIDTH: u32 = 800;

    /// Touches nothing on disk yet.
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn name(image: &ImageRef) -> String {
        format!("{:032x}", fnv128(format!("{}|{}|{}", image.item_id, image.kind, image.tag).as_bytes()))
    }

    pub fn get(&self, image: &ImageRef) -> Option<Vec<u8>> {
        fs::read(self.dir.join(Self::name(image))).ok()
    }

    /// Download it unless it is there already.
    pub fn fetch(&self, client: &Client, image: &ImageRef) -> Result<()> {
        let path = self.dir.join(Self::name(image));
        if path.exists() {
            return Ok(());
        }
        let bytes = client.get_bytes(&url(client.base()?, image, Self::WIDTH))?;
        let tmp = path.with_extension("tmp");
        fs::create_dir_all(&self.dir).and_then(|_| fs::write(&tmp, bytes)).and_then(|_| fs::rename(&tmp, &path)).map_err(|e| Error::Storage(e.to_string()))
    }

    /// Delete everything else.
    pub fn retain(&self, wanted: &[ImageRef]) {
        let names: Vec<String> = wanted.iter().map(Self::name).collect();
        let Ok(dir) = fs::read_dir(&self.dir) else { return };
        for f in dir.flatten() {
            if !names.iter().any(|n| f.file_name().to_str() == Some(n)) {
                let _ = fs::remove_file(f.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn artwork_is_kept_while_wanted() {
        let dir = std::env::temp_dir().join(format!("jg-art-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let image = |id: &str| ImageRef { item_id: id.into(), kind: "Primary", tag: "t".into() };
        let art = Artwork::new(dir.clone());
        for id in ["a", "b"] {
            fs::write(dir.join(Artwork::name(&image(id))), id).unwrap();
        }
        art.retain(&[image("b")]);
        assert_eq!((art.get(&image("a")), art.get(&image("b"))), (None, Some(b"b".to_vec())));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn urls_and_buckets() {
        let i = ImageRef { item_id: "a b".into(), kind: "Primary", tag: "t".into() };
        assert_eq!(url("http://h", &i, 360), "http://h/Items/a%20b/Images/Primary?maxWidth=360&quality=88&format=Jpg&tag=t");
        assert!(url("http://h", &ImageRef { kind: "Logo", ..i }, 540).contains("format=Png"));
        assert_eq!([bucket_width(100.0), bucket_width(361.0), bucket_width(5000.0)], [160, 360, 1920]);
    }

    #[test]
    fn cache_round_trip_and_trim() {
        let dir = std::env::temp_dir().join(format!("jg-cache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let c = DiskCache::new(dir.clone(), 1000);
        for i in 0..5u8 {
            c.put(&format!("k{i}"), &[i; 300]);
            let f = fs::File::options().append(true).open(c.path(&format!("k{i}"))).unwrap();
            f.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(100 + i as u64)).unwrap();
        }
        assert_eq!(c.get("k0").unwrap(), [0u8; 300]); // touched: now the newest
        c.trim();
        assert!(c.get("k0").is_some() && c.get("k1").is_none() && c.get("k4").is_some());
        let _ = fs::remove_dir_all(dir);
    }
}
