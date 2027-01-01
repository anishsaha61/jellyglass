//! Artwork: background fetch and decode, texture upload within a frame budget, and eviction.

use crate::Wake;
use egui::{Color32, ColorImage, Context, TextureHandle, TextureOptions, Vec2};
use image::{imageops::FilterType, RgbImage, RgbaImage};
use jellyglass_app::{
    arr::{Image, Service},
    core::{
        images::{bucket_width, cache_key, fetch, Artwork, DiskCache},
        models::ImageRef,
    },
    seerr::Picture as SeerrPicture,
    App,
};
use std::{
    collections::HashMap,
    sync::{mpsc, Arc, Condvar, Mutex, OnceLock},
};

const THREADS: usize = 4;
const UPLOADS_PER_FRAME: usize = 4;
const TEXTURE_BUDGET: usize = 96 << 20;
const DISK_BUDGET: u64 = 250 << 20;
const RETRY_AFTER: f64 = 15.0;
const FADE: f64 = 0.22;

/// Where a picture comes from.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub enum Art {
    Jellyfin(ImageRef),
    /// The poster of something in Radarr or Sonarr: on their server, or on a public one.
    Arr { service: Service, url: Option<String>, remote: Option<String> },
    /// A picture of TMDB, by the path Seerr gives.
    Seerr(String, SeerrPicture),
}

impl From<ImageRef> for Art {
    fn from(i: ImageRef) -> Self {
        Self::Jellyfin(i)
    }
}

impl Art {
    pub fn poster(service: Service, images: &[Image]) -> Option<Self> {
        let i = images.iter().find(|i| i.cover_type == "poster")?;
        Some(Self::Arr { service, url: i.url.clone(), remote: i.remote_url.clone() })
    }
}

/// What to make of a fetched picture.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Use {
    Picture(u32),
    /// A small, dark, very soft version for the wallpaper.
    Ambient,
}

type Key = (Art, Use);

enum State {
    Wanted,
    Loading,
    Ready(TextureHandle, f64),
    Failed(f64),
}

struct Entry {
    state: State,
    last_used: u64,
}

#[derive(Default)]
struct Shared {
    /// Taken from the back. A key leaves the queue and enters `busy` under one lock, so the UI
    /// thread can never queue the same picture twice.
    queue: Mutex<(Vec<Key>, Vec<Key>)>,
    ready: Condvar,
    cache: OnceLock<DiskCache>,
}

pub struct Picture {
    pub texture: egui::TextureId,
    pub size: Vec2,
    /// 0..1 while fading in.
    pub alpha: f32,
}

pub struct Images {
    entries: HashMap<Key, Entry>,
    shared: Arc<Shared>,
    results: mpsc::Receiver<(Key, Option<ColorImage>)>,
    frame: u64,
    now: f64,
    uploads: usize,
    animating: bool,
}

impl Images {
    pub fn new(cache_dir: std::path::PathBuf, app: Arc<App>, artwork: Arc<Artwork>, wake: Wake) -> Self {
        let shared: Arc<Shared> = Default::default();
        let (tx, results) = mpsc::channel();
        for i in 0..THREADS {
            let (shared, tx, wake, dir) = (shared.clone(), tx.clone(), wake.clone(), cache_dir.clone());
            let (app, artwork) = (app.clone(), artwork.clone());
            std::thread::Builder::new()
                .name(format!("jg-image-{i}"))
                .spawn(move || {
                    // Opening the cache may trim it, so that happens here, off the UI thread.
                    let cache = shared.cache.get_or_init(|| DiskCache::new(dir, DISK_BUDGET));
                    loop {
                        let work = {
                            let mut q = shared.queue.lock().unwrap_or_else(|e| e.into_inner());
                            loop {
                                if let Some(w) = q.0.pop() {
                                    q.1.push(w.clone());
                                    break w;
                                }
                                q = shared.ready.wait(q).unwrap_or_else(|e| e.into_inner());
                            }
                        };
                        let image = load(&work, cache, &app, &artwork);
                        if tx.send((work, image)).is_err() {
                            return;
                        }
                        wake();
                    }
                })
                .expect("spawn image worker");
        }
        Self { entries: HashMap::new(), shared, results, frame: 0, now: 0.0, uploads: 0, animating: false }
    }

    pub fn begin_frame(&mut self, ctx: &Context) {
        self.frame += 1;
        self.now = ctx.input(|i| i.time);
        self.animating = false;
        self.uploads = 0;
        while self.uploads < UPLOADS_PER_FRAME {
            let Ok((key, image)) = self.results.try_recv() else { break };
            self.shared.queue.lock().unwrap_or_else(|e| e.into_inner()).1.retain(|k| *k != key);
            let Some(e) = self.entries.get_mut(&key) else { continue };
            e.state = match image {
                Some(image) => {
                    self.uploads += 1;
                    State::Ready(ctx.load_texture("art", image, TextureOptions::LINEAR), self.now)
                }
                None => State::Failed(self.now),
            };
        }
        self.evict();
    }

    /// Queue exactly what this frame asked for and nobody is loading yet: scrolled-past artwork is
    /// dropped before it costs anything. Returns whether another frame is needed.
    pub fn end_frame(&mut self) -> bool {
        let frame = self.frame;
        let mut q = self.shared.queue.lock().unwrap_or_else(|e| e.into_inner());
        for (key, e) in &mut self.entries {
            if matches!(e.state, State::Wanted) && q.1.contains(key) {
                e.state = State::Loading;
            }
        }
        self.entries.retain(|_, e| !matches!(e.state, State::Wanted) || e.last_used == frame);
        q.0 = self.entries.iter().filter(|(_, e)| matches!(e.state, State::Wanted)).map(|(k, _)| k.clone()).collect();
        // Small jobs (posters) before big ones.
        q.0.sort_by_key(|k| std::cmp::Reverse(if let Use::Picture(px) = k.1 { px } else { 0 }));
        if !q.0.is_empty() {
            self.shared.ready.notify_all();
        }
        self.animating || self.uploads == UPLOADS_PER_FRAME
    }

    /// `width` in physical pixels.
    pub fn get(&mut self, image: &Art, width: f32) -> Option<Picture> {
        self.lookup((image.clone(), Use::Picture(bucket_width(width))))
    }

    /// Whether asking for this picture has not worked, so that something else should be shown.
    pub fn failed(&self, image: &Art, width: f32) -> bool {
        let key = (image.clone(), Use::Picture(bucket_width(width)));
        self.entries.get(&key).is_some_and(|e| matches!(e.state, State::Failed(_)))
    }

    pub fn ambient(&mut self, image: &Art) -> Option<Picture> {
        self.lookup((image.clone(), Use::Ambient))
    }

    fn lookup(&mut self, key: Key) -> Option<Picture> {
        let (frame, now) = (self.frame, self.now);
        let e = self.entries.entry(key).or_insert(Entry { state: State::Wanted, last_used: frame });
        e.last_used = frame;
        match &e.state {
            State::Ready(t, since) => {
                let alpha = ((now - since) / FADE).clamp(0.0, 1.0) as f32;
                self.animating |= alpha < 1.0;
                Some(Picture { texture: t.id(), size: t.resolution_vec2(), alpha })
            }
            State::Failed(at) if now - at > RETRY_AFTER => {
                e.state = State::Wanted;
                None
            }
            _ => None,
        }
    }

    fn evict(&mut self) {
        let bytes = |e: &Entry| if let State::Ready(t, _) = &e.state { t.byte_size() } else { 0 };
        let mut total: usize = self.entries.values().map(bytes).sum();
        if total <= TEXTURE_BUDGET {
            return;
        }
        let mut old: Vec<_> = self.entries.iter().filter(|(_, e)| bytes(e) > 0 && e.last_used + 1 < self.frame).map(|(k, e)| (e.last_used, bytes(e), k.clone())).collect();
        old.sort_by_key(|o| o.0);
        for (_, size, key) in old {
            if total <= TEXTURE_BUDGET * 3 / 4 {
                break;
            }
            self.entries.remove(&key);
            total -= size;
        }
    }
}

fn load((art, usage): &Key, cache: &DiskCache, app: &App, artwork: &Artwork) -> Option<ColorImage> {
    let width = if let Use::Picture(w) = usage { *w } else { 160 };
    let (bytes, cached_as) = match art {
        Art::Jellyfin(image) => {
            // Right after the start the saved pages are on screen a moment before there is a client.
            let client = (0..15).find_map(|i| {
                if i > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                app.client()
            });
            let key = client.as_ref().and_then(|c| c.session()).map(|s| cache_key(&s.server_url, image, width));
            // The cache first: it has the right size. A picture saved for a download needs no server.
            let bytes = key.as_ref().and_then(|k| cache.get(k)).or_else(|| artwork.get(image)).or_else(|| fetch(client.as_ref()?, cache, image, width).map_err(|e| log::debug!("image: {e}")).ok());
            (bytes?, key)
        }
        Art::Arr { service, url, remote } => {
            let client = app.arr(*service)?;
            let image = Image { cover_type: "poster".into(), url: url.clone(), remote_url: remote.clone() };
            let source = client.image_source(&[image], "poster")?;
            let key = format!("arr|{}", source.url);
            let bytes = cache.get(&key).or_else(|| {
                let bytes = client.fetch_image(&source).map_err(|e| log::debug!("poster: {e:?}")).ok()?;
                cache.put(&key, &bytes);
                Some(bytes)
            });
            (bytes?, Some(key))
        }
        Art::Seerr(path, which) => {
            let key = format!("seerr|{which:?}|{path}");
            let bytes = cache.get(&key).or_else(|| {
                let bytes = app.seerr()?.picture(path, *which).map_err(|e| log::debug!("picture: {e}")).ok()?;
                cache.put(&key, &bytes);
                Some(bytes)
            });
            (bytes?, Some(key))
        }
    };
    let mut decoded = match image::load_from_memory(&bytes) {
        Ok(i) if matches!(art, Art::Jellyfin(i) if i.kind == "Logo") => return logo(i.into_rgba8()),
        Ok(i) => i.into_rgb8(),
        Err(e) => {
            log::warn!("undecodable image: {e}");
            if let Some(key) = cached_as {
                cache.remove(&key);
            }
            return None;
        }
    };
    // Not every source scales for us.
    if decoded.width() > width * 3 / 2 {
        let height = (decoded.height() as u64 * width as u64 / decoded.width() as u64).max(1) as u32;
        decoded = image::imageops::resize(&decoded, width, height, FilterType::Triangle);
    }
    Some(to_egui(&if *usage == Use::Ambient { ambient(&decoded) } else { decoded }))
}

fn to_egui(i: &RgbImage) -> ColorImage {
    ColorImage::from_rgb([i.width() as usize, i.height() as usize], i.as_raw())
}

/// A logo without its empty margins. One that is dark all over was made for light backgrounds and
/// becomes white, because ours are dark.
fn logo(mut i: RgbaImage) -> Option<ColorImage> {
    const SOLID: u8 = 40;
    let (mut min, mut max) = ((u32::MAX, u32::MAX), (0, 0));
    let (mut solid, mut dark) = (0u32, 0u32);
    for (x, y, p) in i.enumerate_pixels() {
        if p[3] > SOLID {
            (min, max) = ((min.0.min(x), min.1.min(y)), (max.0.max(x), max.1.max(y)));
            solid += 1;
            dark += u32::from(p.0[..3].iter().all(|c| *c < 80));
        }
    }
    if solid == 0 {
        return None;
    }
    if dark as f32 > solid as f32 * 0.92 {
        i.pixels_mut().for_each(|p| p.0[..3].fill(255));
    }
    let i = image::imageops::crop_imm(&i, min.0, min.1, max.0 - min.0 + 1, max.1 - min.1 + 1).to_image();
    Some(ColorImage::from_rgba_unmultiplied([i.width() as usize, i.height() as usize], i.as_raw()))
}

/// The colours of a picture as a soft field dark enough for white text.
fn ambient(i: &RgbImage) -> RgbImage {
    let mut tiny = image::imageops::resize(i, 4, 7, FilterType::Triangle);
    for p in tiny.pixels_mut() {
        let c = p.0.map(|v| v as f32 / 255.0);
        let l = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
        // Bright art is compressed towards a ceiling, dark art keeps a little glow.
        let k = (0.06 + 0.34 * l / (l + 0.35)) / l.max(0.04);
        p.0 = c.map(|v| ((l + (v - l) * 1.25) * k * 255.0).clamp(0.0, 150.0) as u8);
    }
    let big = image::imageops::resize(&tiny, 48, 96, FilterType::CatmullRom);
    image::imageops::blur(&big, 7.0)
}

/// The part of `image` that covers `rect` without distortion, as UV coordinates.
pub fn cover_uv(image: Vec2, rect: Vec2) -> egui::Rect {
    let (a, b) = (image.x / image.y.max(1.0), rect.x / rect.y.max(1.0));
    let size = if a > b { egui::vec2(b / a, 1.0) } else { egui::vec2(1.0, a / b) };
    egui::Rect::from_center_size(egui::pos2(0.5, 0.5), size)
}

pub fn fade(alpha: f32) -> Color32 {
    Color32::WHITE.gamma_multiply(alpha)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambient_is_always_dark_enough_for_white_text() {
        for c in [[255, 255, 255], [255, 240, 0], [120, 30, 200], [0, 0, 0]] {
            let out = ambient(&RgbImage::from_pixel(160, 240, image::Rgb(c)));
            for p in out.pixels() {
                let l = 0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32;
                assert!(l < 105.0, "{c:?} -> {l}");
            }
        }
    }

    #[test]
    fn logos_lose_their_margins_and_never_stay_black() {
        let ink = |c: [u8; 3]| {
            let mut i = RgbaImage::new(40, 20);
            for x in 10..30 {
                i.put_pixel(x, 5, image::Rgba([c[0], c[1], c[2], 255]));
            }
            let out = logo(i).unwrap();
            assert_eq!(out.resolution(), [20, 1]);
            out.pixels()[0]
        };
        assert_eq!(ink([10, 10, 10]), Color32::WHITE);
        assert_eq!(ink([200, 30, 30]), Color32::from_rgb(200, 30, 30));
        assert!(logo(RgbaImage::new(4, 4)).is_none());
    }

    #[test]
    fn cover_crops_the_long_side() {
        let uv = cover_uv(Vec2::new(200.0, 100.0), Vec2::new(50.0, 50.0));
        assert_eq!((uv.width(), uv.height()), (0.5, 1.0));
    }
}
