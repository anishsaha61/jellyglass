// OWNER: music/offline agent.
// Offline downloads: metadata + artwork blobs in IndexedDB (./db.ts); media bytes are stored as SEGMENTS in IndexedDB
// (store `segments`, one Blob per byte range). Items downloaded by older builds live in the Cache API
// (`jellyglass-media-v1`, record.storage !== 'idb') and are still read from there.
//
// Download engine (v2)
// - URL: the ORIGINAL file (`/Videos|Audio/{id}/stream?static=true`), never a transcode.
// - A `Range: bytes=0-0` probe decides the mode. 206 + known size => parallel ranged mode: N connections (Settings,
//   default 4) pull fixed-size segments from a shared queue; each completed segment is written to IndexedDB at once, so
//   a pause / crash / screen-off / reload only loses the segments that were in flight. Resume = re-queue the missing
//   segments. A server that ignores Range falls back to one streaming connection (cut into segments as it arrives,
//   not resumable).
// - Memory: at most one segment per connection is held in JS memory (a list of chunks, turned into a Blob and handed to
//   IndexedDB); the file is never assembled in memory. Playback assembles `new Blob(segmentBlobs)` lazily (disk-backed).
// - Failures: a segment gets retries with backoff; repeated failures drop concurrency to 1. A killed in-flight request
//   because the page was frozen / backgrounded / offline is NOT an error: the job becomes `paused` (reason
//   background/offline) and resumes automatically when the page returns. Jobs interrupted by a page kill resume on next
//   app start.
// - UI: store updates are throttled to ~4 per second; per-chunk work is just a counter and an array push.
// - Cache keys for legacy items are SYNTHETIC same-origin URLs, so no token is ever persisted.
import { create } from 'zustand';
import { api } from '@/api/jellyfin';
import type { BaseItemDto, MediaSourceInfo } from '@/api/types';
import { getDownloadConnections } from '@/hooks/useDownloadPrefs';
import {
  dbDelete,
  dbDeleteSegments,
  dbGet,
  dbGetAll,
  dbGetSegmentBlobs,
  dbPut,
  dbPutSegment,
  dbSegmentIndices,
  dbSegmentItemIds,
  type ImageRow,
} from './db';
import { configureKeepAlive, updateKeepAlive } from './keepAlive';
import { lifecycleCounters, lifecycleLog } from './lifecycleLog';

export const MEDIA_CACHE_NAME = 'jellyglass-media-v1';
const KEY_PREFIX = '/__jellyglass_offline__/media/';
const MAX_CONCURRENT = 2;
const MiB = 1024 * 1024;
/** Below this size (or without Range support) a single streaming connection is used. */
const RANGED_MIN_TOTAL = 2 * MiB;
const SEQ_SEGMENT = 8 * MiB;
const MAX_TRIES = 4;
const STALL_MS = 20_000;
const UI_INTERVAL_MS = 250; // ~4 UI updates per second

export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'done' | 'error';
export type DownloadKind = 'audio' | 'video';
/** Why a download is paused. Everything except 'user' resumes automatically. */
export type PauseReason = 'user' | 'background' | 'offline' | 'interrupted';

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
  /** 'idb' = segments in IndexedDB (current format). Missing/'cache' = legacy Cache API entry. */
  storage?: 'idb' | 'cache';
  segSize?: number;
  segCount?: number;
  pauseReason?: PauseReason;
  /** Live (memory only): bytes per second. */
  speed?: number;
  /** Live (memory only): connections currently used. */
  connections?: number;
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

/** Thrown when the page went to the background / offline: the job pauses (not an error) and resumes on return. */
class SuspendError extends Error {
  constructor(readonly reason: 'background' | 'offline') {
    super(`suspended: ${reason}`);
    this.name = 'SuspendError';
  }
}
/** Thrown for a request killed by a page freeze that surfaced after the page came back: just restart the pool. */
class RestartSignal extends Error {
  constructor() {
    super('restart');
    this.name = 'RestartSignal';
  }
}

function suspendReason(): 'background' | 'offline' | null {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return 'background';
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
  return null;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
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

/** Segment size: ~total/16, between 1 and 8 MiB (small files still get several segments to parallelise). */
export function pickSegmentSize(total: number): number {
  return Math.max(1 * MiB, Math.min(8 * MiB, Math.ceil(total / 16 / MiB) * MiB));
}

/** Bytes covered by a set of segment indices of a file of `total` bytes. */
function bytesOfSegments(indices: Iterable<number>, total: number, segSize: number): number {
  let n = 0;
  for (const i of indices) n += Math.max(0, Math.min(total, (i + 1) * segSize) - i * segSize);
  return n;
}

/* ------------------------------------------------------------------ store */

interface DownloadState {
  /** All known records: completed (persisted) plus in-flight/paused/errored. */
  records: Record<string, DownloadRecord>;
  /** True once IndexedDB has been read. */
  ready: boolean;
  storage: StorageEstimateInfo | null;

  hydrate: () => Promise<void>;
  /** Fire-and-forget download (errors land in `records[id].error`). */
  start: (item: BaseItemDto) => void;
  cancel: (itemId: string) => void;
  pause: (itemId: string) => void;
  resume: (itemId: string) => void;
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
  pause(itemId) {
    pauseDownload(itemId);
  },
  resume(itemId) {
    resumeDownload(itemId);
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

/** Persist the current in-memory record (without live-only fields) so a page kill leaves a resumable row. */
async function persistRecord(id: string, patch: Partial<DownloadRecord> = {}): Promise<void> {
  const rec = useDownloadStore.getState().records[id];
  if (!rec) return;
  const row: DownloadRecord = { ...rec, ...patch };
  delete row.speed;
  delete row.connections;
  await dbPut('downloads', row);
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
      const records: Record<string, DownloadRecord> = {};
      for (const r of done) records[r.itemId] = r;
      // Unfinished rows: resumable ones (segments in IndexedDB) come back as `paused`; everything else is junk.
      for (const r of rows.filter((x) => x.status !== 'done')) {
        let kept = false;
        if (r.storage === 'idb' && r.segSize && r.totalBytes) {
          // Keep the row even with zero stored segments: a Background Fetch may still be filling them in.
          const idx = await dbSegmentIndices(r.itemId).catch(() => [] as number[]);
          const size = bytesOfSegments(idx, r.totalBytes, r.segSize);
          records[r.itemId] = {
            ...r,
            status: 'paused',
            pauseReason: r.pauseReason === 'user' ? 'user' : (r.pauseReason ?? 'interrupted'),
            size,
            progress: Math.min(1, size / r.totalBytes),
            error: undefined,
          };
          kept = true;
        }
        if (!kept) await Promise.allSettled([dbDelete('downloads', r.itemId), dbDeleteSegments(r.itemId)]);
      }
      useDownloadStore.setState((s) => ({ records: { ...records, ...s.records }, ready: true }));
      void sweepOrphans(new Set(done.map((r) => mediaKey(r.itemId))), new Set(Object.keys(records)));
      setTimeout(() => void autoResume('startup'), 0);
    } catch (err) {
      console.warn('[offline] could not read downloads database', err);
      useDownloadStore.setState({ ready: true });
    }
  })();
  return hydrating;
}

/** Delete legacy cache entries and segments that have no record (e.g. tab closed mid-download of an old build). */
async function sweepOrphans(knownCache: Set<string>, knownIds: Set<string>): Promise<void> {
  try {
    const cache = await openCache();
    const keys = await cache.keys();
    const inflight = new Set(jobs.keys());
    await Promise.all(
      keys
        .filter((req) => !knownCache.has(req.url) && ![...inflight].some((id) => mediaKey(id) === req.url))
        .map((req) => cache.delete(req)),
    );
  } catch {
    /* Cache API unavailable: nothing to sweep */
  }
  try {
    for (const id of await dbSegmentItemIds()) {
      if (!knownIds.has(id) && !jobs.has(id)) await dbDeleteSegments(id);
    }
  } catch {
    /* ignore */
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
  /** Why ctrl was aborted. */
  mode: 'pause' | 'cancel' | null;
  /** Restart the connection pool (drops in-flight requests, keeps stored segments). Set while a pool runs. */
  interrupt: (() => void) | null;
  restartRequested: boolean;
  /** Epoch ms when the page was hidden/frozen while this job ran (0 = not). */
  backgroundedAt: number;
  lastProgressAt: number;
}

const jobs = new Map<string, Job>();
const waiting: Job[] = [];
let running = 0;

function pump(): void {
  while (running < MAX_CONCURRENT) {
    const job = waiting.shift();
    if (!job) break;
    running++;
    job.started = true;
    void runJob(job)
      .then(job.resolve, job.reject)
      .finally(() => {
        running--;
        jobs.delete(job.item.Id);
        refreshKeepAlive();
        void updateWakeLock();
        pump();
      });
  }
  refreshKeepAlive();
  void updateWakeLock();
}

/**
 * Download media (and artwork/metadata) for offline playback. Resolves with the finished record; rejects on
 * failure/cancel/pause (AbortError). Calling it again for an in-flight id returns the same promise. For a paused or
 * failed download this RESUMES from the stored segments.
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
  const job: Job = {
    item,
    ctrl,
    listeners: opts.onProgress ? [opts.onProgress] : [],
    promise,
    resolve,
    reject,
    started: false,
    mode: null,
    interrupt: null,
    restartRequested: false,
    backgroundedAt: 0,
    lastProgressAt: Date.now(),
  };
  jobs.set(item.Id, job);
  const resumable = existing && existing.storage === 'idb' && (existing.status === 'paused' || existing.status === 'error');
  patchRecord(item.Id, {
    item,
    kind,
    status: 'queued',
    progress: resumable ? existing.progress ?? 0 : 0,
    size: resumable ? existing.size : 0,
    error: undefined,
    pauseReason: undefined,
    downloadedAt: new Date().toISOString(),
  });
  waiting.push(job);
  pump();
  return promise;
}

/** Queue several items (e.g. an album's tracks). Resolves when all settled; never rejects. */
export async function downloadMany(items: BaseItemDto[]): Promise<void> {
  await Promise.allSettled(items.filter(canDownloadItem).map((i) => downloadItem(i)));
}

/** Abort a queued, running or paused download and discard partial data. */
export function cancelDownload(itemId: string): void {
  const job = jobs.get(itemId);
  if (!job) {
    const rec = useDownloadStore.getState().records[itemId];
    if (rec && rec.status !== 'done') void removeDownload(itemId);
    return;
  }
  job.mode = 'cancel';
  job.ctrl.abort();
  if (!job.started) {
    const i = waiting.indexOf(job);
    if (i >= 0) waiting.splice(i, 1);
    jobs.delete(itemId);
    dropRecord(itemId);
    job.reject(abortError());
    void removeDownload(itemId);
  }
}

/** Pause a queued or running download; stored segments are kept and `resumeDownload` continues from them. */
export function pauseDownload(itemId: string, reason: PauseReason = 'user'): void {
  const job = jobs.get(itemId);
  if (!job) return;
  job.mode = 'pause';
  if (!job.started) {
    const i = waiting.indexOf(job);
    if (i >= 0) waiting.splice(i, 1);
    jobs.delete(itemId);
    patchRecord(itemId, { status: 'paused', pauseReason: reason, speed: undefined, connections: undefined });
    job.reject(abortError());
    refreshKeepAlive();
    return;
  }
  job.ctrl.abort();
}

export function resumeDownload(itemId: string): void {
  const rec = useDownloadStore.getState().records[itemId];
  if (!rec || (rec.status !== 'paused' && rec.status !== 'error')) return;
  downloadItem(rec.item).catch(() => undefined);
}

export function pauseAllDownloads(): void {
  for (const id of [...jobs.keys()]) pauseDownload(id, 'user');
}

export function resumeAllDownloads(): void {
  for (const r of Object.values(useDownloadStore.getState().records)) if (r.status === 'paused') resumeDownload(r.itemId);
}

configureKeepAlive({ pauseAll: pauseAllDownloads, resumeAll: resumeAllDownloads });

/** Resume downloads that were paused by the system (background / offline / page kill) but not by the user. */
async function autoResume(why: string): Promise<void> {
  if (typeof document === 'undefined' || document.visibilityState === 'hidden') return;
  if (navigator.onLine === false || !api.isAuthenticated) return;
  const todo = Object.values(useDownloadStore.getState().records).filter(
    (r) => r.status === 'paused' && r.pauseReason !== 'user' && !jobs.has(r.itemId),
  );
  for (const r of todo) {
    lifecycleCounters.autoResumes++;
    lifecycleLog(`auto-resume ${r.itemId.slice(0, 8)} (${why}, was ${r.pauseReason})`);
    resumeDownload(r.itemId);
  }
}

/** Segments lost to a suspension, per item (survives the job ending so the resume can count them). */
const requeuedByItem = new Map<string, Set<number>>();

interface RunCtx {
  id: string;
  total: number;
  segSize: number;
  segCount: number;
  done: Set<number>;
  received: number;
}

async function runJob(job: Job): Promise<DownloadRecord> {
  const { ctrl } = job;
  const id = job.item.Id;
  const key = mediaKey(id);
  let resumablePersisted = false;
  let received = 0;
  let total = 0;
  let connections = 1;
  let inPool = false;
  let stallRestarts = 0;
  const samples: Array<[number, number]> = [];
  let speed = 0;

  const emit = () => {
    const now = performance.now();
    samples.push([now, received]);
    while (samples.length > 2 && now - samples[0]![0] > 4000) samples.shift();
    const first = samples[0]!;
    speed = now - first[0] > 0 ? ((received - first[1]) / (now - first[0])) * 1000 : 0;
    const fraction = total > 0 ? Math.min(1, received / total) : 0;
    patchRecord(id, { size: received, totalBytes: total || undefined, progress: fraction, speed, connections });
    for (const l of job.listeners) l(fraction);
    refreshKeepAlive();
  };
  const timer = setInterval(() => {
    emit();
    // Stall watchdog: visible, online, pool running, no byte for STALL_MS => drop the connections and re-queue.
    if (inPool && !suspendReason() && Date.now() - job.lastProgressAt > STALL_MS) {
      lifecycleCounters.stallRestarts++;
      lifecycleLog(`stall watchdog: no data for ${STALL_MS / 1000}s, restarting connections`);
      job.lastProgressAt = Date.now();
      if (++stallRestarts > 5) job.ctrl.abort(new Error('Download stalled'));
      else job.interrupt?.();
    }
  }, UI_INTERVAL_MS);

  const fetchOpts = (range: string | null, signal: AbortSignal): RequestInit => ({
    headers: range ? { Range: range } : {},
    cache: 'no-store',
    signal,
  });

  try {
    patchRecord(id, { status: 'downloading', pauseReason: undefined });
    refreshKeepAlive();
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

    // ORIGINAL file bytes (static=true): never a transcode / remux. Token goes in the query so the request is a
    // CORS-"simple" one (Range is safelisted) and needs no preflight per segment.
    const url = api.url(kind === 'audio' ? `/Audio/${id}/stream` : `/Videos/${id}/stream`, {
      static: true,
      MediaSourceId: source?.Id,
      DeviceId: api.deviceId,
      ...api.tokenQuery(),
    });

    // Probe: does the server honour Range, and how big is the file?
    const probe = await fetch(url, fetchOpts('bytes=0-0', ctrl.signal));
    if (!probe.ok) throw new Error(probe.status === 401 ? 'Not signed in' : `Server returned ${probe.status}`);
    const ct = probe.headers.get('content-type');
    if (ct && /json|html/i.test(ct)) throw new Error('Server did not return media for this item');
    const mime = guessMime(kind, container, ct);
    let ranged = false;
    let seqResponse: Response | null = null;
    if (probe.status === 206) {
      const m = /\/(\d+)\s*$/.exec(probe.headers.get('content-range') ?? '');
      total = m ? Number(m[1]) : expected;
      ranged = total >= RANGED_MIN_TOTAL;
      void probe.body?.cancel().catch(() => undefined);
      if (!total) total = Number(probe.headers.get('content-length')) || 0;
    } else {
      total = Number(probe.headers.get('content-length')) || expected || 0;
      seqResponse = probe; // server ignored Range: this response is the whole file, stream it
    }

    const prev = useDownloadStore.getState().records[id];
    let resumeFrom = ranged && prev?.storage === 'idb' && prev.segSize && prev.totalBytes === total ? prev : undefined;
    if (!resumeFrom) await dbDeleteSegments(id).catch(() => undefined);

    const segSize = resumeFrom?.segSize ?? (ranged ? pickSegmentSize(total) : SEQ_SEGMENT);
    const stored = resumeFrom ? new Set(await dbSegmentIndices(id)) : new Set<number>();
    const segCount = ranged ? Math.ceil(total / segSize) : 0;
    for (const i of [...stored]) if (i >= segCount) stored.delete(i);
    if (resumeFrom) lifecycleLog(`resume ${id.slice(0, 8)}: ${stored.size}/${segCount} segments already stored`);
    received = bytesOfSegments(stored, total, segSize);
    resumeFrom = undefined;

    await assertSpace(total ? total - received : 0);

    const hasImage = await storeArtwork(item, ctrl.signal);
    patchRecord(id, { item, hasImage, container, kind, mimeType: mime, totalBytes: total || undefined, size: received });

    let finalSegCount: number;
    if (ranged) {
      connections = Math.min(getDownloadConnections(), Math.max(1, segCount));
      patchRecord(id, { storage: 'idb', segSize, segCount, connections });
      await persistRecord(id, { status: 'downloading', pauseReason: undefined, storage: 'idb', segSize, segCount, totalBytes: total, mimeType: mime });
      resumablePersisted = true;
      const ctx: RunCtx = { id, total, segSize, segCount, done: stored, received };
      let viaBg = false;
      if (total >= BG_MIN_TOTAL && stored.size < segCount) {
        const bgm = await backgroundFetchManager();
        if (bgm) {
          try {
            viaBg = await runViaBackgroundFetch(job, ctx, bgm, url, item.Name ?? 'media', (abs) => {
              received = abs;
            });
          } catch (e) {
            if (isAbort(e) || ctrl.signal.aborted) throw e;
            lifecycleLog(`background fetch unusable: ${describeError(e)}`);
          }
        }
      }
      if (!viaBg) {
      inPool = true;
      try {
        await runPool(
          job,
          ctx,
          url,
          fetchOpts,
          connections,
          (n) => {
            received += n;
            job.lastProgressAt = Date.now();
          },
          (n) => {
            received -= n; // bytes of a failed attempt are taken back
          },
          (n) => {
            connections = n;
          },
        );
      } finally {
        inPool = false;
      }
      }
      finalSegCount = segCount;
    } else {
      // No Range support (or tiny file): one streaming connection, cut into segments as it arrives. Not resumable.
      connections = 1;
      const res = seqResponse ?? (await fetch(url, fetchOpts(null, ctrl.signal)));
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      inPool = true;
      try {
        finalSegCount = await streamToSegments(id, res, ctrl.signal, (n) => {
          received += n;
          job.lastProgressAt = Date.now();
        });
      } finally {
        inPool = false;
      }
      if (!total) total = received;
    }
    if (ctrl.signal.aborted) throw abortError();
    clearInterval(timer);
    patchRecord(id, { speed: undefined, connections: undefined });
    received = total || received;
    emit();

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
      storage: 'idb',
      segSize,
      segCount: finalSegCount,
    };
    await dbPut('downloads', record);
    patchRecord(id, { ...record, speed: undefined, connections: undefined });
    for (const l of job.listeners) l(1);
    void useDownloadStore.getState().refreshStorage();
    return record;
  } catch (err) {
    clearInterval(timer);
    const aborted = isAbort(err) || ctrl.signal.aborted;
    const suspend = err instanceof SuspendError ? err : null;
    const live = { speed: undefined, connections: undefined };

    if ((job.mode === 'pause' && aborted) || suspend) {
      const reason: PauseReason = suspend ? suspend.reason : 'user';
      if (suspend) {
        lifecycleCounters.autoPauses++;
        lifecycleLog(`auto-pause ${id.slice(0, 8)}: ${suspend.reason}`);
      }
      if (resumablePersisted) {
        patchRecord(id, { status: 'paused', pauseReason: reason, error: undefined, ...live });
        await persistRecord(id, { status: 'paused', pauseReason: reason }).catch(() => undefined);
      } else {
        // Nothing resumable yet (probe / no Range support): keep the entry as paused, restart on resume.
        await Promise.allSettled([dbDeleteSegments(id), dbDelete('downloads', id)]);
        patchRecord(id, { status: 'paused', pauseReason: reason, size: 0, progress: 0, ...live });
      }
      throw abortError();
    }

    if (aborted && !(err instanceof Error && err.message === 'Download stalled')) {
      await rollback(id, key);
      dropRecord(id);
      throw abortError();
    }

    const message = describeError(err);
    if (resumablePersisted) {
      // Keep the finished segments: "Retry" resumes instead of starting over.
      patchRecord(id, { status: 'error', error: message, progress: undefined, ...live });
      await persistRecord(id, { status: 'error', error: message }).catch(() => undefined);
    } else {
      await rollback(id, key);
      patchRecord(id, { status: 'error', error: message, progress: undefined, ...live });
    }
    throw new Error(message);
  }
}

async function rollback(id: string, key: string): Promise<void> {
  await Promise.allSettled([
    openCache().then((c) => c.delete(key)).catch(() => undefined),
    dbDelete('images', id),
    dbDelete('downloads', id),
    dbDeleteSegments(id),
  ]);
  revokeBlobUrl(id);
}

/* ------------------------------------------------------------------ optional Background Fetch path */

/** Written by Diagnostics > "Background fetch test" when a real background fetch succeeded against the current server. */
export const BGFETCH_FLAG_KEY = 'jellyglass.bgFetch';
const BG_MIN_TOTAL = 16 * MiB;

interface BgRegistration {
  id: string;
  result: '' | 'success' | 'failure';
  failureReason: string;
  downloaded: number;
  abort: () => Promise<boolean>;
  addEventListener: (type: 'progress', cb: () => void) => void;
  removeEventListener: (type: 'progress', cb: () => void) => void;
}
interface BgManager {
  fetch: (id: string, reqs: Request[], opts: { title: string; icons: Array<{ src: string; sizes: string; type: string }>; downloadTotal: number }) => Promise<BgRegistration>;
  get: (id: string) => Promise<BgRegistration | undefined>;
  getIds: () => Promise<string[]>;
}

async function backgroundFetchManager(): Promise<BgManager | null> {
  try {
    const raw = localStorage.getItem(BGFETCH_FLAG_KEY);
    const flag = raw ? (JSON.parse(raw) as { ok?: boolean; server?: string }) : null;
    if (!flag?.ok || flag.server !== api.serverUrl) return null;
    if (!('serviceWorker' in navigator) || !('BackgroundFetchManager' in self)) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg && 'backgroundFetch' in reg ? (reg as unknown as { backgroundFetch: BgManager }).backgroundFetch : null;
  } catch {
    return null;
  }
}

/**
 * Hand the missing segments to the browser (Background Fetch). Chrome keeps downloading with a system notification
 * while the screen is off or the page is closed; the service worker (public/bgfetch-sw.js) writes the finished
 * segments to IndexedDB. Returns false when the fetch failed (caller falls back to the in-page pool).
 */
async function runViaBackgroundFetch(
  job: Job,
  ctx: RunCtx,
  bgm: BgManager,
  url: string,
  title: string,
  onBytes: (absolute: number) => void,
): Promise<boolean> {
  const { id, total, segSize, segCount, done } = ctx;
  const missing: number[] = [];
  for (let i = 0; i < segCount; i++) if (!done.has(i)) missing.push(i);
  if (!missing.length) return true;
  const base = bytesOfSegments(done, total, segSize);
  const prefix = `jg-dl:${id}:${segSize}:`;
  let bg: BgRegistration | undefined;
  for (const existing of await bgm.getIds()) {
    if (existing.startsWith(prefix)) bg = await bgm.get(existing);
  }
  if (bg) lifecycleLog(`background fetch: re-attached to ${bg.id.slice(0, 24)}`);
  else {
    const reqs = missing.map((i) => {
      const start = i * segSize;
      const end = Math.min(total - 1, start + segSize - 1);
      return new Request(url, { headers: { Range: `bytes=${start}-${end}` }, cache: 'no-store' });
    });
    bg = await bgm.fetch(`${prefix}${Date.now()}`, reqs, {
      title: `Downloading ${title}`,
      icons: [{ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' }],
      downloadTotal: bytesOfSegments(missing, total, segSize),
    });
    lifecycleLog(`background fetch: started ${missing.length} segments`);
  }
  const reg = bg;
  const onProgress = () => {
    onBytes(base + reg.downloaded);
    job.lastProgressAt = Date.now();
  };
  reg.addEventListener('progress', onProgress);
  const abort = () => void reg.abort().catch(() => undefined);
  job.ctrl.signal.addEventListener('abort', abort, { once: true });
  try {
    while (reg.result === '') {
      if (job.ctrl.signal.aborted) throw abortError();
      onProgress();
      await sleep(500, job.ctrl.signal);
    }
    if (reg.result !== 'success') {
      lifecycleLog(`background fetch failed (${reg.failureReason}); using in-page downloader`);
      return false;
    }
    // The service worker is writing the segments: wait until they all show up.
    for (let t = 0; t < 120; t++) {
      const have = new Set(await dbSegmentIndices(id));
      if (missing.every((i) => have.has(i))) {
        for (const i of missing) done.add(i);
        onBytes(total);
        return true;
      }
      await sleep(500, job.ctrl.signal);
    }
    return false;
  } finally {
    reg.removeEventListener('progress', onProgress);
    job.ctrl.signal.removeEventListener('abort', abort);
  }
}

/** Pull the missing segments through N parallel connections. Restarts itself after an interrupt (stall / return from background). */
async function runPool(
  job: Job,
  ctx: RunCtx,
  url: string,
  fetchOpts: (range: string | null, signal: AbortSignal) => RequestInit,
  connections: number,
  addBytes: (n: number) => void,
  subBytes: (n: number) => void,
  setConnections: (n: number) => void,
): Promise<void> {
  const { id, total, segSize, segCount, done } = ctx;
  const outer = job.ctrl.signal;
  const requeued = requeuedByItem.get(id) ?? new Set<number>();
  requeuedByItem.set(id, requeued);
  let limit = connections;

  for (;;) {
    const queue: number[] = [];
    for (let i = 0; i < segCount; i++) if (!done.has(i)) queue.push(i);
    if (!queue.length) return;
    const attempt = new AbortController();
    const onOuter = () => attempt.abort();
    outer.addEventListener('abort', onOuter, { once: true });
    job.interrupt = () => {
      job.restartRequested = true;
      attempt.abort();
    };

    const worker = async (wid: number): Promise<void> => {
      while (queue.length) {
        if (wid >= limit) return; // concurrency was reduced: this worker retires
        const index = queue.shift()!;
        for (let tryNo = 0; ; tryNo++) {
          let got = 0;
          try {
            const start = index * segSize;
            const end = Math.min(total - 1, start + segSize - 1);
            const res = await fetch(url, fetchOpts(`bytes=${start}-${end}`, attempt.signal));
            if (res.status !== 206) {
              void res.body?.cancel().catch(() => undefined);
              throw new Error(res.status === 200 ? 'Server stopped honouring Range requests' : `Server returned ${res.status}`);
            }
            const m = /bytes (\d+)-/.exec(res.headers.get('content-range') ?? '');
            if (m && Number(m[1]) !== start) throw new Error('Server returned the wrong byte range');
            const reader = res.body!.getReader();
            const chunks: Uint8Array[] = [];
            for (;;) {
              const { done: d, value } = await reader.read();
              if (d) break;
              chunks.push(value);
              got += value.byteLength;
              addBytes(value.byteLength);
            }
            if (got !== end - start + 1) throw new Error(`Short segment (${got} of ${end - start + 1} bytes)`);
            await dbPutSegment(id, index, new Blob(chunks as BlobPart[]));
            done.add(index);
            if (requeued.delete(index)) lifecycleCounters.resumedSegments++;
            break;
          } catch (err) {
            subBytes(got);
            if (attempt.signal.aborted) throw err;
            if (isQuotaError(err)) throw err;
            const why = suspendReason();
            if (why) {
              lifecycleCounters.abortedWhileHidden++;
              requeued.add(index);
              lifecycleLog(`segment ${index} lost while ${why}`);
              throw new SuspendError(why);
            }
            if (job.backgroundedAt) {
              // The page was frozen: this request died with it. Not a real failure.
              lifecycleCounters.abortedWhileHidden++;
              requeued.add(index);
              lifecycleLog(`segment ${index} lost across a freeze; restarting connections`);
              throw new RestartSignal();
            }
            if (tryNo >= MAX_TRIES - 1) throw err;
            if (tryNo >= 1 && limit > 1) {
              limit = 1; // repeated failures: fall back to a single connection
              setConnections(1);
              lifecycleLog('repeated segment failures: falling back to 1 connection');
            }
            await sleep(400 * 3 ** tryNo + Math.random() * 200, attempt.signal);
          }
        }
      }
    };

    try {
      await Promise.all(
        Array.from({ length: connections }, (_, w) =>
          worker(w).catch((e) => {
            attempt.abort();
            throw e;
          }),
        ),
      );
      return;
    } catch (err) {
      if (outer.aborted) throw err;
      if (err instanceof SuspendError) throw err;
      if (job.restartRequested || err instanceof RestartSignal) {
        job.restartRequested = false;
        job.backgroundedAt = 0;
        continue;
      }
      // Promise.all rejects with the first error; an AbortError caused by a sibling is not the real cause.
      throw err;
    } finally {
      outer.removeEventListener('abort', onOuter);
      job.interrupt = null;
    }
  }
}

/** Single-connection fallback: stream the body into ~8 MiB segments. */
async function streamToSegments(id: string, res: Response, signal: AbortSignal, addBytes: (n: number) => void): Promise<number> {
  await dbDeleteSegments(id);
  if (!res.body) {
    const blob = await res.blob();
    addBytes(blob.size);
    await dbPutSegment(id, 0, blob);
    return 1;
  }
  const reader = res.body.getReader();
  let chunks: Uint8Array[] = [];
  let bytes = 0;
  let index = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
      addBytes(value.byteLength);
      if (bytes >= SEQ_SEGMENT) {
        await dbPutSegment(id, index++, new Blob(chunks as BlobPart[]));
        chunks = [];
        bytes = 0;
      }
    }
  } catch (err) {
    const why = suspendReason();
    if (!signal.aborted && why) throw new SuspendError(why);
    throw err;
  }
  if (bytes > 0 || index === 0) await dbPutSegment(id, index++, new Blob(chunks as BlobPart[]));
  return index;
}

async function requestPersistence(): Promise<void> {
  try {
    if (navigator.storage?.persisted && (await navigator.storage.persisted())) return;
    await navigator.storage?.persist?.();
  } catch {
    /* best effort */
  }
}

async function assertSpace(needed: number): Promise<void> {
  if (!needed || !navigator.storage?.estimate) return;
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    if (quota > 0 && quota - usage < needed * 1.02) throw new DOMException(QUOTA_MESSAGE, 'QuotaExceededError');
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

/* ------------------------------------------------------------------ keep-alive / wake lock / lifecycle */

function refreshKeepAlive(): void {
  let active = 0;
  let sum = 0;
  let speed = 0;
  for (const j of jobs.values()) {
    if (!j.started) continue;
    const r = useDownloadStore.getState().records[j.item.Id];
    if (!r || r.status !== 'downloading') continue;
    active++;
    sum += r.progress ?? 0;
    speed += r.speed ?? 0;
  }
  updateKeepAlive({ active, progress: active ? sum / active : 0, speed });
}

let wakeLock: WakeLockSentinel | null = null;

/** Screen Wake Lock while a download runs and the page is visible (released automatically when the screen turns off). */
async function updateWakeLock(): Promise<void> {
  if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
  const want = running > 0 && document.visibilityState === 'visible';
  try {
    if (want && !wakeLock) {
      const s = await navigator.wakeLock.request('screen');
      wakeLock = s;
      s.addEventListener('release', () => {
        if (wakeLock === s) wakeLock = null;
      });
      if (running === 0) {
        wakeLock = null;
        await s.release();
      }
    } else if (!want && wakeLock) {
      const w = wakeLock;
      wakeLock = null;
      await w.release();
    }
  } catch {
    /* denied (e.g. low battery) or page hidden: best effort */
  }
}

function onHidden(why: string): void {
  lifecycleLog(`page ${why} (running jobs: ${running})`);
  for (const j of jobs.values()) if (j.started && !j.backgroundedAt) j.backgroundedAt = Date.now();
  void updateWakeLock();
}

function onReturn(why: string): void {
  if (document.visibilityState === 'hidden') return;
  if (why === 'visible' || why === 'resume') lifecycleLog(`page ${why} (running jobs: ${running})`);
  void updateWakeLock();
  const now = Date.now();
  let any = false;
  for (const j of jobs.values()) {
    if (j.started && j.backgroundedAt) {
      any = true;
      // Requests may have been killed by a freeze without erroring yet: if nothing arrived recently, restart them.
      if (now - j.lastProgressAt > 3000) j.interrupt?.();
      j.backgroundedAt = 0;
    }
  }
  if (any) lifecycleLog(`page returned (${why}); connections refreshed`);
  void autoResume(why);
}

if (typeof window !== 'undefined') {
  document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? onHidden('hidden') : onReturn('visible')));
  document.addEventListener('freeze', () => onHidden('frozen'));
  document.addEventListener('resume', () => onReturn('resume'));
  window.addEventListener('pagehide', () => onHidden('pagehide'));
  window.addEventListener('pageshow', () => onReturn('pageshow'));
  window.addEventListener('online', () => onReturn('online'));
  window.addEventListener('offline', () => lifecycleLog('network offline'));
  window.addEventListener('focus', () => onReturn('focus'));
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
  await Promise.allSettled([dbDelete('downloads', itemId), dbDelete('images', itemId), dbDeleteSegments(itemId)]);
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
 * New-format items assemble `new Blob(segments)` lazily (the parts are disk-backed IndexedDB blobs, so nothing is
 * copied into memory); legacy items come from the Cache API. The URL is cached per id and revoked by `removeDownload`.
 * Video offline playback requires a browser-playable container/codec.
 */
export async function getDownloadBlobUrl(itemId: string): Promise<string | null> {
  const cached = blobUrls.get(itemId);
  if (cached) return cached;
  const pending = blobPending.get(itemId);
  if (pending) return pending;
  const p = (async () => {
    try {
      await hydrate();
      const rec = useDownloadStore.getState().records[itemId];
      if (rec?.status !== 'done') return null;
      let blob: Blob | null = null;
      if (rec.storage === 'idb') {
        const parts = await dbGetSegmentBlobs(itemId);
        if (parts.length !== rec.segCount) {
          // Segments evicted by the browser: forget the stale record so the UI is truthful.
          void removeDownload(itemId);
          return null;
        }
        blob = new Blob(parts, { type: rec.mimeType ?? '' });
      } else {
        const cache = await openCache();
        const res = await cache.match(mediaKey(itemId));
        if (!res) {
          void removeDownload(itemId);
          return null;
        }
        blob = await res.blob();
      }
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
