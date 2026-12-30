// Image loader for Jellyfin artwork that works from an https page against a plain-http server (mixed content).
//
// Why: on https://app with http://192.168.x.x:8096 as Jellyfin, Chrome blocks/auto-upgrades `<img src="http://...">`
// subresources, while fetch()/XHR to the same server work. So for exactly that situation (https page + http image URL)
// we fetch() the bytes ourselves and hand the <img> a `blob:` URL, which is never mixed content and never taints a
// canvas. Every other situation (https server, same origin, http page) starts with plain <img src> (see `needsBlob`) and
// falls back to this loader when that fails (see JellyImg).
//
// Features: in-flight dedupe, concurrency limit (6), AbortController cancel, in-memory LRU of object URLs (cap 300,
// evicted URLs are revoked, URLs still in use are never evicted), and a persistent copy in the Cache API
// (`jellyfin-images-v2`, keyed by the URL WITHOUT its ApiKey so tokens are never stored).

/** Cache API name; wiped on logout. */
export const IMAGE_CACHE_NAME = 'jellyfin-images-v2';
const MAX_ENTRIES = 300;
const MAX_CONCURRENT = 6;
const PERSIST_MAX_ENTRIES = 500;
const PERSIST_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CACHED_AT_HEADER = 'x-jg-cached-at';
export const FORCE_BLOB_KEY = 'jellyglass.forceBlobImages';

// ---------------------------------------------------------------------------
// Decision + helpers
// ---------------------------------------------------------------------------

function forced(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(FORCE_BLOB_KEY) === '1';
  } catch {
    return false;
  }
}

/** True when `url` must be loaded through fetch()+blob: instead of a plain <img src>. */
export function needsBlob(url: string | null | undefined): url is string {
  if (!url || typeof location === 'undefined') return false;
  if (url.startsWith('blob:') || url.startsWith('data:')) return false;
  if (forced()) return true;
  if (location.protocol !== 'https:') return false;
  try {
    return new URL(url, location.href).protocol === 'http:';
  } catch {
    return false;
  }
}

/** The URL minus its token (ApiKey / api_key): cache key for both the LRU and the Cache API. */
export function imageKey(url: string): string {
  try {
    const u = new URL(url, typeof location !== 'undefined' ? location.href : undefined);
    for (const k of [...u.searchParams.keys()]) {
      if (k.toLowerCase() === 'apikey' || k.toLowerCase() === 'api_key') u.searchParams.delete(k);
    }
    return u.href;
  } catch {
    return url;
  }
}

/** Can a failed plain <img src=url> be retried through fetch()+blob? Only for http(s) images on another origin. */
export function canRetryAsBlob(url: string | null | undefined): url is string {
  if (!url || typeof location === 'undefined') return false;
  try {
    const u = new URL(url, location.href);
    return /^https?:$/.test(u.protocol) && u.origin !== location.origin;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Persistent cache (Cache API)
// ---------------------------------------------------------------------------

let puts = 0;

async function persistedGet(key: string): Promise<Blob | null> {
  try {
    if (typeof caches === 'undefined') return null;
    const cache = await caches.open(IMAGE_CACHE_NAME);
    const res = await cache.match(key);
    if (!res || res.status !== 200 || res.type === 'opaque') return null;
    const at = Number(res.headers.get(CACHED_AT_HEADER));
    if (at && Date.now() - at > PERSIST_MAX_AGE_MS) {
      void cache.delete(key).catch(() => undefined);
      return null;
    }
    const blob = await res.blob();
    return blob.size > 0 && (!blob.type || blob.type.startsWith('image/')) ? blob : null;
  } catch {
    return null;
  }
}

async function persistedPut(key: string, blob: Blob): Promise<void> {
  try {
    if (typeof caches === 'undefined') return;
    const cache = await caches.open(IMAGE_CACHE_NAME);
    await cache.put(key, new Response(blob, { headers: { 'content-type': blob.type || 'image/jpeg', [CACHED_AT_HEADER]: String(Date.now()) } }));
    if (++puts % 40 === 0) {
      const keys = await cache.keys();
      for (const k of keys.slice(0, Math.max(0, keys.length - PERSIST_MAX_ENTRIES))) await cache.delete(k);
    }
  } catch {
    /* quota or unsupported: persistence is best-effort */
  }
}

// ---------------------------------------------------------------------------
// In-memory LRU + queue
// ---------------------------------------------------------------------------

interface Entry {
  key: string;
  url: string;
  refs: number;
  objectUrl?: string;
  promise: Promise<string>;
  ctrl?: AbortController;
  started: boolean;
  done: boolean;
  resolve: (url: string) => void;
  reject: (err: unknown) => void;
}

const entries = new Map<string, Entry>(); // insertion order = LRU order (oldest first)
const queue: Entry[] = [];
let active = 0;

export interface ImageHandle {
  /** blob: URL to put in <img src> / CSS / MediaSession. Valid until `release()` (and then possibly longer, LRU). */
  src: string;
  release: () => void;
}

function touch(e: Entry): void {
  entries.delete(e.key);
  entries.set(e.key, e);
}

function evict(): void {
  let loaded = 0;
  for (const e of entries.values()) if (e.objectUrl) loaded++;
  if (loaded <= MAX_ENTRIES) return;
  for (const e of [...entries.values()]) {
    if (loaded <= MAX_ENTRIES) break;
    if (e.refs > 0 || !e.objectUrl) continue;
    URL.revokeObjectURL(e.objectUrl);
    entries.delete(e.key);
    loaded--;
  }
}

function drop(e: Entry): void {
  if (entries.get(e.key) === e) entries.delete(e.key);
  const i = queue.indexOf(e);
  if (i >= 0) queue.splice(i, 1);
  e.ctrl?.abort();
}

/**
 * credentials omitted: the token travels in the ApiKey query parameter already.
 * An OLDER service worker build (still active until the user accepts the update prompt) had an image route that matched
 * http cross-origin image URLs and failed on them (mixed content inside the worker), which made even this fetch throw.
 * That route skips requests carrying a Range header, and `Range: bytes=0-` is CORS-safelisted and returns the whole
 * file, so retry with it once and remember that it is needed.
 */
let needRangeBypass = false;
async function fetchImage(url: string, signal: AbortSignal): Promise<Response> {
  const withRange = { credentials: 'omit' as const, signal, headers: { Range: 'bytes=0-' } };
  if (needRangeBypass) return fetch(url, withRange);
  try {
    return await fetch(url, { credentials: 'omit', signal });
  } catch (err) {
    if (signal.aborted || typeof navigator === 'undefined' || !navigator.serviceWorker?.controller) throw err;
    const res = await fetch(url, withRange); // throws again if it is a genuine network/CORS error
    needRangeBypass = true;
    return res;
  }
}

const RETRY_DELAY_MS = 1200;
/** One more try after a network failure (Wi-Fi waking up, server restarting), skipping the HTTP cache. */
async function fetchWithRetry(url: string, signal: AbortSignal): Promise<Response> {
  try {
    return await fetchImage(url, signal);
  } catch (err) {
    if (signal.aborted || navigator.onLine === false) throw err;
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    if (signal.aborted) throw err;
    return fetch(url, { credentials: 'omit', signal, cache: 'reload' });
  }
}

async function run(e: Entry): Promise<string> {
  const ctrl = (e.ctrl = new AbortController());
  let blob = await persistedGet(e.key);
  if (ctrl.signal.aborted) throw new DOMException('aborted', 'AbortError');
  if (!blob) {
    const res = await fetchWithRetry(e.url, ctrl.signal);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    blob = await res.blob();
    if (blob.size === 0 || (blob.type && !blob.type.startsWith('image/'))) throw new Error(`not an image (${blob.type || 'empty'})`);
    void persistedPut(e.key, blob);
  }
  if (ctrl.signal.aborted) throw new DOMException('aborted', 'AbortError');
  return URL.createObjectURL(blob);
}

function pump(): void {
  while (active < MAX_CONCURRENT && queue.length) {
    const e = queue.shift()!;
    e.started = true;
    active++;
    run(e)
      .then((objectUrl) => {
        e.objectUrl = objectUrl;
        e.done = true;
        e.resolve(objectUrl);
        evict();
      })
      .catch((err) => {
        e.done = true;
        if (entries.get(e.key) === e) entries.delete(e.key); // allow retry
        e.reject(err);
      })
      .finally(() => {
        active--;
        pump();
      });
  }
}

function getOrCreate(url: string): Entry {
  const key = imageKey(url);
  let e = entries.get(key);
  if (e) {
    touch(e);
    return e;
  }
  const created = { key, url, refs: 0, started: false, done: false } as Entry;
  created.promise = new Promise<string>((res, rej) => {
    created.resolve = res;
    created.reject = rej;
  });
  e = created;
  e.promise.catch(() => undefined); // avoid unhandled-rejection noise when every waiter bailed out
  entries.set(key, e);
  queue.push(e);
  pump();
  return e;
}

/** Synchronous lookup: the blob URL if this image is already in memory (does not hold a reference). */
export function peekImage(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  const e = entries.get(imageKey(url));
  return e?.objectUrl;
}

/**
 * Load an image through fetch() and return a blob: URL handle. Concurrent calls for the same image share one request.
 * Call `release()` when the URL is no longer displayed so the LRU may revoke it. Abort `signal` to cancel waiting;
 * the underlying request is cancelled once nobody is waiting for it any more.
 */
export function acquireImage(url: string, signal?: AbortSignal): Promise<ImageHandle> {
  const e = getOrCreate(url);
  e.refs++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    e.refs--;
    if (e.refs <= 0 && !e.done) drop(e); // nobody wants it: dequeue / cancel
    else evict();
  };
  return new Promise<ImageHandle>((resolve, reject) => {
    const onAbort = () => {
      release();
      reject(new DOMException('aborted', 'AbortError'));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    e.promise.then(
      (src) => {
        signal?.removeEventListener('abort', onAbort);
        if (released) return; // aborted meanwhile
        resolve({ src, release });
      },
      (err) => {
        signal?.removeEventListener('abort', onAbort);
        if (released) return;
        released = true;
        e.refs--;
        reject(err);
      },
    );
  });
}

/** Drop everything held in memory (called on logout). Persistent cache is deleted separately by the caller. */
export function clearImageMemory(): void {
  for (const e of [...entries.values()]) {
    if (e.objectUrl) URL.revokeObjectURL(e.objectUrl);
    drop(e);
  }
  entries.clear();
}

/** Logout clean-up: forget blobs in memory and delete the persistent image cache. */
export function clearImageCaches(): void {
  clearImageMemory();
  if (typeof caches !== 'undefined') {
    for (const name of ['jellyfin-images-v1', IMAGE_CACHE_NAME]) void caches.delete(name).catch(() => undefined);
  }
}

/** Test/diagnostic helper. */
export function imageLoaderStats(): { entries: number; active: number; queued: number } {
  return { entries: entries.size, active, queued: queue.length };
}
