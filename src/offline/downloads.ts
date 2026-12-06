// OWNER: music/offline agent.
// Offline downloads: metadata + artwork blobs in IndexedDB (./db.ts), media bytes in the Cache API
// (`jellyglass-media-v1`). Everything here works from the page context (no service-worker dependency).
//
// Design notes
// - Cache keys are SYNTHETIC same-origin URLs (`/__jellyglass_offline__/media/<id>`), never the Jellyfin stream URL,
//   so no api_key/token is ever persisted and cache entries survive token changes.
// - Auth for the download request uses the Authorization header (not api_key in the URL).
// - Progress is measured by wrapping the response body in a pass-through ReadableStream that is handed to
//   `cache.put`, so the file is streamed to disk and never held fully in memory.
// - Playback: `getDownloadBlobUrl(id)` returns an object URL for an <audio>/<video> src. Browsers back cache-derived
//   Blobs with disk storage, so large files are fine. Video: offline playback only works if the original
//   container/codec is browser-playable (e.g. H.264/AAC mp4). mkv/HEVC/DTS etc. will download but may not play.
// - Safari/iOS may evict script-writable storage for sites not used for 7 days unless installed to the home screen;
//   we request `navigator.storage.persist()` on first download to reduce eviction elsewhere.
import { create } from 'zustand';
import { api } from '@/api/jellyfin';
import type { BaseItemDto, MediaSourceInfo } from '@/api/types';
import { dbDelete, dbGet, dbGetAll, dbPut, type ImageRow } from './db';

export const MEDIA_CACHE_NAME = 'jellyglass-media-v1';
const KEY_PREFIX = '/__jellyglass_offline__/media/';
const MAX_CONCURRENT = 2;

export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'error';
export type DownloadKind = 'audio' | 'video';

export interface DownloadRecord {
  itemId: string;
  item: BaseItemDto;
  /** Bytes stored (while downloading: bytes received so far). */
  size: number;
  /** ISO timestamp. */
  downloadedAt: string;
  status: DownloadStatus;
  progress?: number; // 0..1
  error?: string;
  kind?: DownloadKind;
  mimeType?: string;
  container?: string;
  /** Total expected bytes if known. */
  totalBytes?: number;
  /** True when an artwork blob is stored in IndexedDB. */
  hasImage?: boolean;
}

export interface DownloadOptions {
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

export interface StorageEstimateInfo {
  /** Origin usage in bytes (all storage, from navigator.storage.estimate). */
  usage: number;
  /** Origin quota in bytes (0 if unknown). */
  quota: number;
  /** Whether persistent storage was granted. */
  persisted: boolean;
  /** Sum of completed download sizes. */
  downloadsBytes: number;
}

/* ------------------------------------------------------------------ helpers */

function mediaKey(id: string): string {
  return new URL(`${KEY_PREFIX}${encodeURIComponent(id)}`, window.location.origin).href;
}

function openCache(): Promise<Cache> {
  if (typeof caches === 'undefined') throw new Error('Cache Storage is not available in this browser');
  return caches.open(MEDIA_CACHE_NAME);
}

function abortError(): DOMException {
  return new DOMException('Download cancelled', 'AbortError');
}

function isAbort(err: unknown): boolean {
  return (err instanceof DOMException && err.name === 'AbortError') || (err instanceof Error && err.name === 'AbortError');
}

function isQuotaError(err: unknown): boolean {
  if (err instanceof DOMException && (err.name === 'QuotaExceededError' || err.code === 22)) return true;
  return err instanceof Error && /quota|storage.*full|no space/i.test(err.message);
}

const QUOTA_MESSAGE = 'Not enough storage space. Remove some downloads or free up device storage, then try again.';

function describeError(err: unknown): string {
  if (isQuotaError(err)) return QUOTA_MESSAGE;
  if (err instanceof Error) return err.message || 'Download failed';
  return 'Download failed';
}

export function downloadKindOf(item: BaseItemDto): DownloadKind | null {
  if (item.Type === 'Audio' || item.MediaType === 'Audio') return 'audio';
  if (item.Type === 'Movie' || item.Type === 'Episode' || item.Type === 'Video' || item.Type === 'MusicVideo' || item.MediaType === 'Video') {
    return 'video';
  }
  return null;
}

/** True for items that map to a single downloadable file (tracks, movies, episodes). */
export function canDownloadItem(item: BaseItemDto): boolean {
  return downloadKindOf(item) !== null;
}

const MIME_BY_EXT: Record<string, string> = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  wma: 'audio/x-ms-wma',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  ts: 'video/mp2t',
};

function pickContainer(item: BaseItemDto, source?: MediaSourceInfo): string | undefined {
  const raw = source?.Container ?? item.Container;
  if (!raw) {
    const m = /\.([a-z0-9]{2,5})$/i.exec(source?.Path ?? '');
    return m?.[1]?.toLowerCase();
  }
  const parts = raw.toLowerCase().split(',').map((p) => p.trim());
  return parts.find((p) => p in MIME_BY_EXT) ?? parts[0];
}

function guessMime(kind: DownloadKind, container: string | undefined, header: string | null): string {
  if (header && !/octet-stream|text\/|json|html/i.test(header)) return header.split(';')[0]!.trim();
  if (container && MIME_BY_EXT[container]) {
    const mime = MIME_BY_EXT[container]!;
    // webm / mp4 containers carrying audio-only should be labelled audio/*.
    if (kind === 'audio' && mime.startsWith('video/')) return mime.replace('video/', 'audio/');
    return mime;
  }
  return kind === 'audio' ? 'audio/mpeg' : 'video/mp4';
}

/* ------------------------------------------------------------------ store */

interface DownloadState {
  /** All known records: completed (persisted) plus in-flight/errored (memory only). */
  records: Record<string, DownloadRecord>;
  /** True once IndexedDB has been read. */
  ready: boolean;
  storage: StorageEstimateInfo | null;

  hydrate: () => Promise<void>;
  /** Fire-and-forget download (errors land in `records[id].error`). */
  start: (item: BaseItemDto) => void;
  cancel: (itemId: string) => void;
  remove: (itemId: string) => Promise<void>;
  refreshStorage: () => Promise<StorageEstimateInfo>;
}

export const useDownloadStore = create<DownloadState>()((set) => ({
  records: {},
  ready: false,
  storage: null,

  hydrate: () => hydrate(),
  start(item) {
    downloadItem(item).catch(() => undefined);
  },
  cancel(itemId) {
    cancelDownload(itemId);
  },
  remove: (itemId) => removeDownload(itemId),
  async refreshStorage() {
    const info = await getStorageEstimate();
    set({ storage: info });
    return info;
  },
}));

function patchRecord(id: string, patch: Partial<DownloadRecord> & { item?: BaseItemDto }): void {
  useDownloadStore.setState((s) => {
    const prev = s.records[id];
    if (!prev && !patch.item) return s;
    const next = { ...(prev ?? ({ itemId: id, size: 0, downloadedAt: new Date().toISOString(), status: 'queued' } as DownloadRecord)), ...patch };
    return { records: { ...s.records, [id]: next as DownloadRecord } };
  });
}

function dropRecord(id: string): void {
  useDownloadStore.setState((s) => {
    if (!(id in s.records)) return s;
    const records = { ...s.records };
    delete records[id];
    return { records };
  });
}

/* ------------------------------------------------------------------ hydrate */

let hydrating: Promise<void> | null = null;

function hydrate(): Promise<void> {
  if (useDownloadStore.getState().ready) return Promise.resolve();
  if (hydrating) return hydrating;
  hydrating = (async () => {
    try {
      const rows = await dbGetAll<DownloadRecord>('downloads');
      const done = rows.filter((r) => r.status === 'done');
      // Leftovers from an interrupted session: remove their rows.
      await Promise.all(rows.filter((r) => r.status !== 'done').map((r) => dbDelete('downloads', r.itemId).catch(() => undefined)));
      const records: Record<string, DownloadRecord> = {};
      for (const r of done) records[r.itemId] = r;
      useDownloadStore.setState((s) => ({ records: { ...records, ...s.records }, ready: true }));
      void sweepOrphans(new Set(done.map((r) => mediaKey(r.itemId))));
    } catch (err) {
      console.warn('[offline] could not read downloads database', err);
      useDownloadStore.setState({ ready: true });
    }
  })();
  return hydrating;
}

/** Delete cache entries that have no completed record (e.g. tab closed mid-download). */
async function sweepOrphans(known: Set<string>): Promise<void> {
  try {
    const cache = await openCache();
    const keys = await cache.keys();
    const inflight = new Set(jobs.keys());
    await Promise.all(
      keys
        .filter((req) => !known.has(req.url) && ![...inflight].some((id) => mediaKey(id) === req.url))
        .map((req) => cache.delete(req)),
    );
  } catch {
    /* Cache API unavailable: nothing to sweep */
  }
}

/* ------------------------------------------------------------------ download engine */

interface Job {
  item: BaseItemDto;
  ctrl: AbortController;
  listeners: Array<(fraction: number) => void>;
  promise: Promise<DownloadRecord>;
  resolve: (r: DownloadRecord) => void;
  reject: (e: unknown) => void;
  started: boolean;
}

const jobs = new Map<string, Job>();
const waiting: Job[] = [];
let running = 0;

function pump(): void {
  while (running < MAX_CONCURRENT) {
    const job = waiting.shift();
    if (!job) return;
    running++;
    job.started = true;
    void runJob(job)
      .then(job.resolve, job.reject)
      .finally(() => {
        running--;
        jobs.delete(job.item.Id);
        pump();
      });
  }
}

/**
 * Download media (and artwork/metadata) for offline playback. Resolves with the finished record; rejects on
 * failure/cancel (AbortError). Calling it again for an in-flight id returns the same promise.
 */
export async function downloadItem(item: BaseItemDto, opts: DownloadOptions = {}): Promise<DownloadRecord> {
  await hydrate();
  const existing = useDownloadStore.getState().records[item.Id];
  if (existing?.status === 'done') return existing;

  const live = jobs.get(item.Id);
  if (live) {
    if (opts.onProgress) live.listeners.push(opts.onProgress);
    opts.signal?.addEventListener('abort', () => live.ctrl.abort(), { once: true });
    return live.promise;
  }

  const kind = downloadKindOf(item);
  if (!kind) throw new Error('This item type cannot be downloaded');
  if (!api.isAuthenticated) throw new Error('Sign in to download');

  const ctrl = new AbortController();
  if (opts.signal) {
    if (opts.signal.aborted) throw abortError();
    opts.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  }
  let resolve!: (r: DownloadRecord) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<DownloadRecord>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const job: Job = { item, ctrl, listeners: opts.onProgress ? [opts.onProgress] : [], promise, resolve, reject, started: false };
  jobs.set(item.Id, job);
  patchRecord(item.Id, { item, kind, status: 'queued', progress: 0, size: 0, error: undefined, downloadedAt: new Date().toISOString() });
  waiting.push(job);
  pump();
  return promise;
}

/** Queue several items (e.g. an album's tracks). Resolves when all settled; never rejects. */
export async function downloadMany(items: BaseItemDto[]): Promise<void> {
  await Promise.allSettled(items.filter(canDownloadItem).map((i) => downloadItem(i)));
}

/** Abort a queued or running download and discard partial data. */
export function cancelDownload(itemId: string): void {
  const job = jobs.get(itemId);
  if (!job) return;
  job.ctrl.abort();
  if (!job.started) {
    const i = waiting.indexOf(job);
    if (i >= 0) waiting.splice(i, 1);
    jobs.delete(itemId);
    dropRecord(itemId);
    job.reject(abortError());
  }
}

async function runJob(job: Job): Promise<DownloadRecord> {
  const { ctrl } = job;
  const id = job.item.Id;
  const key = mediaKey(id);
  let cache: Cache | null = null;
  try {
    patchRecord(id, { status: 'downloading', progress: 0 });
    await requestPersistence();

    // The list DTOs usually lack MediaSources; fetch the full item when needed.
    let item = job.item;
    if (!item.MediaSources?.length) {
      const full = await api.getItem(id, ctrl.signal);
      item = { ...item, ...full };
    }
    const kind = downloadKindOf(item)!;
    const source = item.MediaSources?.[0];
    const container = pickContainer(item, source);
    const expected = source?.Size ?? 0;

    await assertSpace(expected);

    const hasImage = await storeArtwork(item, ctrl.signal);
    patchRecord(id, { item, hasImage, container, totalBytes: expected || undefined });

    cache = await openCache();
    const url = api.url(kind === 'audio' ? `/Audio/${id}/stream` : `/Videos/${id}/stream`, {
      static: true,
      MediaSourceId: source?.Id,
      DeviceId: api.deviceId,
    });
    const auth = api.authHeader();
    const res = await fetch(url, { headers: { Authorization: auth, 'X-Emby-Authorization': auth }, signal: ctrl.signal });
    if (!res.ok) throw new Error(res.status === 401 ? 'Not signed in' : `Server returned ${res.status}`);
    const ct = res.headers.get('content-type');
    if (ct && /json|html/i.test(ct)) throw new Error('Server did not return media for this item');
    const total = Number(res.headers.get('content-length')) || expected || 0;
    const mime = guessMime(kind, container, ct);

    let received = 0;
    let lastEmit = 0;
    const emit = (force = false) => {
      const now = performance.now();
      if (!force && now - lastEmit < 200) return;
      lastEmit = now;
      const fraction = total > 0 ? Math.min(1, received / total) : 0;
      patchRecord(id, { size: received, totalBytes: total || undefined, progress: fraction });
      for (const l of job.listeners) l(fraction);
    };

    const body = res.body;
    let stream: BodyInit;
    if (body) {
      const reader = body.getReader();
      stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          received += value.byteLength;
          emit();
          controller.enqueue(value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
    } else {
      const blob = await res.blob();
      received = blob.size;
      stream = blob;
    }

    await cache.put(key, new Response(stream, { status: 200, headers: { 'Content-Type': mime } }));
    if (ctrl.signal.aborted) throw abortError();
    emit(true);

    const record: DownloadRecord = {
      itemId: id,
      item,
      size: received,
      downloadedAt: new Date().toISOString(),
      status: 'done',
      progress: 1,
      kind,
      mimeType: mime,
      container,
      totalBytes: total || received,
      hasImage,
    };
    await dbPut('downloads', record);
    patchRecord(id, record);
    for (const l of job.listeners) l(1);
    void useDownloadStore.getState().refreshStorage();
    return record;
  } catch (err) {
    // Roll back partial data.
    await Promise.allSettled([
      (cache ?? (await openCache().catch(() => null)))?.delete(key),
      dbDelete('images', id),
      dbDelete('downloads', id),
    ]);
    revokeBlobUrl(id);
    if (isAbort(err) || ctrl.signal.aborted) {
      dropRecord(id);
      throw abortError();
    }
    const message = describeError(err);
    patchRecord(id, { status: 'error', error: message, progress: undefined });
    throw new Error(message);
  }
}

async function requestPersistence(): Promise<void> {
  try {
    if (navigator.storage?.persisted && (await navigator.storage.persisted())) return;
    await navigator.storage?.persist?.();
  } catch {
    /* best effort */
  }
}

async function assertSpace(expected: number): Promise<void> {
  if (!expected || !navigator.storage?.estimate) return;
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    if (quota > 0 && quota - usage < expected * 1.02) throw new DOMException(QUOTA_MESSAGE, 'QuotaExceededError');
  } catch (err) {
    if (isQuotaError(err)) throw err;
  }
}

/** Fetch the Primary artwork for the item and keep it in IndexedDB. Never throws (except abort). */
async function storeArtwork(item: BaseItemDto, signal: AbortSignal): Promise<boolean> {
  const url = api.imageUrl(item, 'Primary', { maxWidth: 600 });
  if (!url) return false;
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return false;
    const blob = await res.blob();
    if (!blob.type.startsWith('image/')) return false;
    await dbPut<ImageRow>('images', { itemId: item.Id, blob });
    return true;
  } catch (err) {
    if (isAbort(err)) throw err;
    return false;
  }
}

/* ------------------------------------------------------------------ public queries */

export async function removeDownload(itemId: string): Promise<void> {
  if (jobs.has(itemId)) {
    cancelDownload(itemId);
    const job = jobs.get(itemId);
    // A running job cleans up after itself; wait for it so callers see a settled state.
    if (job) await job.promise.catch(() => undefined);
    return;
  }
  revokeBlobUrl(itemId);
  revokeImageUrl(itemId);
  try {
    const cache = await openCache();
    await cache.delete(mediaKey(itemId));
  } catch {
    /* ignore */
  }
  await Promise.allSettled([dbDelete('downloads', itemId), dbDelete('images', itemId)]);
  dropRecord(itemId);
  void useDownloadStore.getState().refreshStorage();
}

export async function clearAllDownloads(): Promise<void> {
  await hydrate();
  const ids = Object.keys(useDownloadStore.getState().records);
  await Promise.all(ids.map((id) => removeDownload(id)));
}

/** Completed downloads (reads IndexedDB only; works offline). Newest first. */
export async function listDownloads(): Promise<DownloadRecord[]> {
  await hydrate();
  return Object.values(useDownloadStore.getState().records)
    .filter((r) => r.status === 'done')
    .sort((a, b) => b.downloadedAt.localeCompare(a.downloadedAt));
}

export async function isDownloaded(itemId: string): Promise<boolean> {
  await hydrate();
  return useDownloadStore.getState().records[itemId]?.status === 'done';
}

/** Sync check for already-hydrated state (false before hydration completes). */
export function isDownloadedSync(itemId: string): boolean {
  return useDownloadStore.getState().records[itemId]?.status === 'done';
}

export async function getDownloadRecord(itemId: string): Promise<DownloadRecord | undefined> {
  await hydrate();
  return useDownloadStore.getState().records[itemId];
}

/** React helper: live record (any status) for an item id. */
export function useDownloadRecord(itemId: string | undefined): DownloadRecord | undefined {
  return useDownloadStore((s) => (itemId ? s.records[itemId] : undefined));
}

/**
 * Subscribe to changes of the downloads list / progress. Callback gets the current records (all statuses).
 * Returns an unsubscribe function.
 */
export function subscribeDownloads(cb: (records: DownloadRecord[]) => void): () => void {
  return useDownloadStore.subscribe((state, prev) => {
    if (state.records !== prev.records) cb(Object.values(state.records));
  });
}

const blobUrls = new Map<string, string>();
const blobPending = new Map<string, Promise<string | null>>();

function revokeBlobUrl(id: string): void {
  const url = blobUrls.get(id);
  if (url) URL.revokeObjectURL(url);
  blobUrls.delete(id);
}

/**
 * Object URL for the downloaded media bytes (usable as <audio>/<video> src), or null if not downloaded / evicted.
 * The URL is cached per id and revoked by `removeDownload`. Video offline playback requires a browser-playable
 * container/codec.
 */
export async function getDownloadBlobUrl(itemId: string): Promise<string | null> {
  const cached = blobUrls.get(itemId);
  if (cached) return cached;
  const pending = blobPending.get(itemId);
  if (pending) return pending;
  const p = (async () => {
    try {
      await hydrate();
      if (!isDownloadedSync(itemId)) return null;
      const cache = await openCache();
      const res = await cache.match(mediaKey(itemId));
      if (!res) {
        // Entry evicted by the browser: forget the stale record so the UI is truthful.
        void removeDownload(itemId);
        return null;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      blobUrls.set(itemId, url);
      return url;
    } catch (err) {
      console.warn('[offline] failed to open download', err);
      return null;
    } finally {
      blobPending.delete(itemId);
    }
  })();
  blobPending.set(itemId, p);
  return p;
}

const imageUrls = new Map<string, string>();

function revokeImageUrl(id: string): void {
  const url = imageUrls.get(id);
  if (url) URL.revokeObjectURL(url);
  imageUrls.delete(id);
}

/** Object URL for the stored artwork of a downloaded item (null if none). */
export async function getOfflineImageUrl(itemId: string): Promise<string | null> {
  const cached = imageUrls.get(itemId);
  if (cached) return cached;
  try {
    const row = await dbGet<ImageRow>('images', itemId);
    if (!row) return null;
    const url = URL.createObjectURL(row.blob);
    imageUrls.set(itemId, url);
    return url;
  } catch {
    return null;
  }
}

export async function getStorageEstimate(): Promise<StorageEstimateInfo> {
  await hydrate();
  let usage = 0;
  let quota = 0;
  let persisted = false;
  try {
    const est = await navigator.storage?.estimate?.();
    usage = est?.usage ?? 0;
    quota = est?.quota ?? 0;
    persisted = (await navigator.storage?.persisted?.()) ?? false;
  } catch {
    /* unsupported */
  }
  const downloadsBytes = Object.values(useDownloadStore.getState().records)
    .filter((r) => r.status === 'done')
    .reduce((sum, r) => sum + r.size, 0);
  return { usage, quota, persisted, downloadsBytes };
}

if (typeof window !== 'undefined') {
  void hydrate();
}
