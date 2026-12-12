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
//   IndexedDB), plus a bounded write buffer; connections x segment + buffer is kept within memoryBudget() (connections
//   are reduced, never the segment size). The file is never assembled in memory.
// - Segment size: SEGMENT_SIZE (32 MiB) for NEW jobs; each job stores its own `segSize` in its record and a resume
//   always uses that (jobs of older builds have 8 MiB segments). Playback assembles `new Blob(segmentBlobs)` lazily (disk-backed).
// - Failures: a segment gets retries with backoff; repeated failures drop concurrency to 1. A killed in-flight request
//   because the page was frozen / backgrounded / offline is NOT an error: the job becomes `paused` (reason
//   background/offline) and resumes automatically when the page returns. Jobs interrupted by a page kill resume on next
//   app start.
// - UI: store updates are throttled to ~4 per second; per-chunk work is just a counter and an array push.
// - Cache keys for legacy items are SYNTHETIC same-origin URLs, so no token is ever persisted.
// - Variants: 'original' (above) or 'compatible': a progressive server transcode (`/Videos/{id}/stream.mp4?static=false`,
//   see ./compat.ts) for files this browser cannot play offline. One connection, no Content-Length, not resumable;
//   progress is estimated from the expected size.
// - Every completed download is VERIFIED (./integrity.ts: all segments present, right sizes, sum = file size, header)
//   before it is marked done; a failed check is an error (ranged downloads keep their good segments: Retry refetches the rest).
// - Playback (./playback.ts) hands the assembled Blob to <video> WITHOUT copying it. Nothing here deletes a completed
//   download unless the user asks.
// - Sidecars (./sidecars.ts): extra audio tracks / text subtitles of a video download, stored in the `tracks` store and
//   listed in `record.sidecars`. They are counted in the stored size, and removing the download removes them.
import { create } from 'zustand';
import { api } from '@/api/jellyfin';
import type { BaseItemDto, MediaSourceInfo } from '@/api/types';
import { getDownloadConnections } from '@/hooks/useDownloadPrefs';
import {
  dbDelete,
  dbDeletePartials,
  dbDeleteSegment,
  dbDeleteSegments,
  dbDeleteTracks,
  dbGet,
  dbGetAll,
  dbGetPartials,
  dbGetSegmentBlobs,
  dbPut,
  dbPutPartial,
  dbPutSegment,
  dbPutSegments,
  dbSegmentIndices,
  dbSegmentItemIds,
  type ImageRow,
} from './db';
import { configureKeepAlive, updateKeepAlive } from './keepAlive';
import { analyzeCompat, normalizeContainer, playingAudioIndex, type CompatVerdict } from './compat';
import { verifyStoredMedia, type SegmentLayout, type VerifyResult } from './integrity';
import { lifecycleCounters, lifecycleLog } from './lifecycleLog';
import type { AudioRoute } from './audioExtract';

export const MEDIA_CACHE_NAME = 'jellyglass-media-v1';
const KEY_PREFIX = '/__jellyglass_offline__/media/';
const MAX_CONCURRENT = 2;
const MiB = 1024 * 1024;
/** Below this size (or without Range support) a single streaming connection is used. */
const RANGED_MIN_TOTAL = 2 * MiB;
/**
 * Default segment size for NEW jobs (the single place this number lives). Every job stores its own `segSize` in its
 * record when it is created and resumes with THAT value, so jobs started by older builds (8 MiB segments) keep working.
 */
export const SEGMENT_SIZE = 32 * MiB;
/** Smallest segment (piece) a small file is cut into so it still spreads over all connections. */
const MIN_SEGMENT = 1 * MiB;
/** Segment size of the single-connection streaming fallback (not resumable; unrelated to the ranged segment size). */
const SEQ_SEGMENT = 8 * MiB;
const MAX_TRIES = 4;
const STALL_MS = 20_000;
const UI_INTERVAL_MS = 250; // ~4 UI updates per second
/** Chrome (and other browsers) open at most 6 HTTP/1.1 connections per host; a plain-http Jellyfin has no HTTP/2. */
export const HTTP1_PER_HOST = 6;
/** Interrupted segments keep their bytes (partial segment) when at least this much arrived. */
const MIN_PARTIAL = 256 * 1024;
/** Received-but-not-yet-written bytes the write buffer may hold before network readers wait (see `writeBufferLimit`). */
const WRITE_BUFFER_MIN = 16 * MiB;
/** Upper bound for the RAM the downloader may hold per job: connections x segment (being received) + write buffer. */
const MEMORY_BUDGET_MAX = 256 * MiB;
/** Segments committed per IndexedDB transaction when several are waiting. */
const WRITE_BATCH = 1;
/** IndexedDB transactions the writer keeps queued at once. */
const WRITE_PIPELINE = 2;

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
  /** 'original' file (default) or a 'compatible' copy transcoded by the server for offline playback. */
  variant?: DownloadVariant;
  /** How segments are cut ('ranged' fixed size / 'stream' variable). Missing on records of older builds (inferred). */
  layout?: SegmentLayout;
  /** Offline playability of the stored file on this device, decided when the download started (see ./compat.ts). */
  compat?: CompatSnapshot;
  /** Compatible copies: expected size (no Content-Length from a transcode); progress is estimated from it. */
  estimatedBytes?: number;
  /** Compatible copies: Jellyfin play session of the transcode (to stop it on cancel). */
  playSessionId?: string;
  /** Last integrity check (at completion, or Downloads > Details > Verify). */
  verify?: VerifyResult;
  /** Last attempt to play this download (visible in Downloads > Details and the Diagnostics report). */
  lastPlayback?: PlaybackAttempt;
  /** Live (memory only): bytes per second. */
  speed?: number;
  /** Live (memory only): connections currently used. */
  connections?: number;
  /** Live (memory only): truthful engine instrumentation for the current / last run (Downloads > details, Diagnostics). */
  stats?: DownloadStats;
  /**
   * Jellyfin stream index of the audio track a plain <video> plays from the stored file (the only embedded track the
   * browser can play: see compat.playingAudioIndex). Set at completion; older records compute it from `item`.
   */
  embeddedAudioIndex?: number;
  /** Extra audio tracks / subtitles kept as separate small files next to the video (./sidecars.ts). */
  sidecars?: SidecarInfo[];
}

export type SidecarKind = 'audio' | 'subtitle';
export type SidecarStatus = 'queued' | 'downloading' | 'done' | 'error';

/** One sidecar file of a video download: an extra audio track (audio-only stream from Jellyfin) or a WebVTT subtitle. */
export interface SidecarInfo {
  /** 'a{streamIndex}' / 's{streamIndex}': key in the `tracks` store. */
  key: string;
  kind: SidecarKind;
  /** Jellyfin stream index in the item's (original) media source. */
  streamIndex: number;
  status: SidecarStatus;
  /** Bytes stored (done) or received so far. */
  size: number;
  estimatedBytes?: number;
  /** Live (not persisted while downloading): 0..1 (estimated for a transcode). */
  progress?: number;
  error?: string;
  /** Number of stored parts (done). */
  parts?: number;
  mime: string;
  /** Output codec / channels of the stored file (e.g. 'aac', 2). */
  codec?: string;
  channels?: number;
  /** What the server does for it (one line for Details). */
  what?: string;
  label: string;
  language?: string;
  /** Measured duration of the stored audio (s), for the completeness check. */
  durationSec?: number;
  /** Seconds to add to the video time to get the sidecar time (start-time difference; 0 for Jellyfin's output). */
  offsetSec?: number;
  mediaSourceId?: string;
  addedAt: string;
  /** Failed attempts of the current request (restarted from the beginning each time). */
  attempts?: number;
  /** Audio: the picture track Jellyfin adds was removed while downloading (false = stored as the server sent it). */
  audioOnly?: boolean;
  /** Audio: where the track comes from (decided when it starts; see ./audioExtract.ts). */
  route?: AudioRoute;
  /** Audio: one line on why that route was chosen. */
  routeReason?: string;
  /** Audio: routes that failed for this track (the runner falls back to the next one). */
  failedRoutes?: AudioRoute[];
  /** Audio: last failure of a route that was given up (shown with the fallback). */
  fallbackNote?: string;
  /** Paused by the user: stays queued but does not start until resumed. */
  held?: boolean;
  /** Live (memory only, not persisted): measurements of the run in progress. */
  live?: SidecarRunStats;
  /** Measurements of the last finished run (persisted; Details + Diagnostics report). */
  run?: SidecarRunStats;
}

/** Truthful instrumentation of one sidecar run (local extraction or server request). */
export interface SidecarRunStats {
  route: AudioRoute | 'subtitle';
  /** Epoch ms. */
  startedAt: number;
  elapsedMs: number;
  /** Bytes taken in: from the network (server) or the part of the stored file read so far (local, estimated). */
  bytesIn: number;
  /** Bytes stored so far. */
  bytesOut: number;
  /** Media time produced so far (s) and the total (s). */
  mediaSec: number;
  durationSec: number;
  /** Media seconds per wall-clock second (server: its conversion speed as a multiple of real time). */
  rtx: number;
  /** Input bytes per second. */
  bps: number;
  /** Seconds left at the current speed (0 = unknown). */
  etaSec: number;
  /** Server: request parameters without credentials (for the report). Local: file size / parts. */
  request?: string;
  /** Local: peak bytes the worker held in parts waiting to be stored. */
  peakHeld?: number;
  finishedAt?: number;
  ok?: boolean;
  note?: string;
}

/** Bytes a download occupies: the file plus its sidecars. */
export function storedSizeOf(rec: Pick<DownloadRecord, 'size' | 'sidecars'>): number {
  return rec.size + (rec.sidecars ?? []).reduce((n, s) => n + (s.status === 'done' || s.status === 'downloading' ? s.size : 0), 0);
}

export type DownloadVariant = 'original' | 'compatible';

export interface CompatSnapshot {
  verdict: CompatVerdict;
  summary: string;
  reasons: string[];
  notes?: string[];
}

export interface PlaybackAttempt {
  at: string;
  ok: boolean;
  /** 'blob' = Blob URL of the stored segments; 'sw' = service worker byte-range route. */
  via: 'blob' | 'sw' | 'none';
  /** MediaError code (1-4) when the element failed. */
  code?: number;
  message: string;
  /** Silent problems seen while it played (no picture / no sound). */
  warnings?: string[];
}

/** Which code path moves the bytes. */
export type DownloadPath = 'in-page' | 'background-fetch' | 'single-stream';

/**
 * Measured, not configured: what the engine is actually doing. Everything here is observed in the page (chunk lengths
 * from the response body readers, wall-clock time spent in IndexedDB transactions, fetch() calls waiting for headers).
 */
export interface DownloadStats {
  path: DownloadPath;
  /** Why this path (e.g. "Range probe 206 -> parallel ranged", "Background Fetch enabled by Diagnostics test"). */
  pathNote: string;
  /** Result of the `Range: bytes=0-0` probe, e.g. "206 bytes 0-0/1834012345" or "200 (Range ignored)". */
  probe: string;
  /** Set when the engine fell back from what was requested (no Range support, repeated failures, ...). */
  fallback?: string;
  /** Settings > Downloads > Parallel connections. */
  requested: number;
  /** Connections the pool runs with after clamps (segments left, browser per-host limit, shared with another job). */
  effective: number;
  clampNote?: string;
  /** Set when the memory budget (not the setting or the server) reduced the connections: "limited to N connections by memory budget (...)". */
  memoryNote?: string;
  /** RAM budget (bytes) for this run's connection buffers + write buffer, and the write buffer's share of it. */
  memoryBudget?: number;
  writeBufferLimit?: number;
  /** Requests currently streaming a body (response headers received, body being read). */
  active: number;
  /** fetch() calls issued but without response headers yet (queued by the browser, or the server is slow to answer). */
  waiting: number;
  /** Highest `active` seen during this run: the parallelism the browser + server really delivered. */
  maxActive: number;
  /** Bytes received from the network in this run (sum of body chunk lengths). */
  netBytes: number;
  /** Network rate over the last ~4 s (bytes/s, chunk lengths). */
  netBps: number;
  /** Network rate averaged over the whole run. */
  avgBps: number;
  runMs: number;
  /** Segment writes committed to IndexedDB in this run, bytes, and wall time the writer spent in transactions. */
  idbWrites: number;
  idbBytes: number;
  idbBusyMs: number;
  /** Time network readers were blocked because the write buffer was full (storage could not keep up). */
  idbBlockedMs: number;
  /** Bytes received but not yet committed (bounded in-memory write buffer). */
  bufferedBytes: number;
  segSize: number;
  segCount: number;
  storedSegments: number;
  /** Bytes kept from interrupted segments (partial segments restored on resume). */
  partialBytesRestored: number;
}

export interface DownloadOptions {
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /** Default: the variant of an existing (paused / failed) record, else 'original'. */
  variant?: DownloadVariant;
  /** Sidecars to fetch once the file is done (chosen in the download-time track picker; see ./sidecars.ts). */
  sidecars?: SidecarInfo[];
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
  // Jellyfin lists MP4 as "mov,mp4,m4a,...": prefer the real container over the first alias (was "mov" -> video/quicktime).
  const norm = normalizeContainer(raw, source?.Path);
  if (norm && norm in MIME_BY_EXT) return norm;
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

/**
 * Segment size for a NEW job: `SEGMENT_SIZE` (32 MiB), except for files too small to give every connection a full
 * segment: those are cut into about `connections` equal pieces (never below 1 MiB), so a 100 MB file still uses all
 * connections instead of 3. Whole MiB, and at least `connections` pieces whenever the file allows it.
 */
export function pickSegmentSize(total: number, connections = 4): number {
  const conns = Math.max(1, Math.floor(connections));
  if (total >= SEGMENT_SIZE * conns) return SEGMENT_SIZE;
  let seg = Math.max(MIN_SEGMENT, Math.ceil(total / conns / MiB) * MiB);
  while (seg > MIN_SEGMENT && Math.ceil(total / seg) < conns) seg -= MiB; // rounding up must not lose a piece
  return Math.min(SEGMENT_SIZE, seg);
}

/** RAM budget for one download's buffers: 256 MiB, less on phones that report little memory (navigator.deviceMemory, GB). */
export function memoryBudget(deviceMemoryGb: number | undefined = (navigator as { deviceMemory?: number }).deviceMemory): number {
  if (!deviceMemoryGb || deviceMemoryGb <= 0) return MEMORY_BUDGET_MAX;
  if (deviceMemoryGb <= 2) return 128 * MiB;
  if (deviceMemoryGb <= 4) return 192 * MiB;
  return MEMORY_BUDGET_MAX;
}

/**
 * Connections the memory budget allows for `segSize`-byte segments: every connection may hold one whole segment while
 * it is being received, and the write buffer needs room for at least one more finished segment. Never below 1.
 */
export function connectionsForBudget(segSize: number, budget: number): number {
  return Math.max(1, Math.floor(budget / Math.max(1, segSize)) - 1);
}

/**
 * Bytes of FINISHED segments the write buffer may hold while connections are receiving the next ones. Scales with the
 * segment size and is derived from the budget, so connections x segSize + this stays within the budget (a reader that
 * finds the buffer full waits). One segment minimum: a single segment must always be acceptable.
 */
export function writeBufferLimit(segSize: number, connections: number, budget: number): number {
  const inFlight = connections * segSize;
  return Math.max(segSize, Math.min(Math.max(WRITE_BUFFER_MIN, inFlight), budget - inFlight));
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
  start: (item: BaseItemDto, variant?: DownloadVariant) => void;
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
  start(item, variant) {
    downloadItem(item, { variant }).catch(() => undefined);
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
  delete row.stats;
  await dbPut('downloads', row);
}

/** Bytes really stored for an item: complete segments plus partial segments (of segments not complete). */
async function storedBytes(id: string, total: number, segSize: number): Promise<{ bytes: number; indices: number[]; partials: Map<number, Blob> }> {
  const indices = await dbSegmentIndices(id).catch(() => [] as number[]);
  const partials = await dbGetPartials(id).catch(() => new Map<number, Blob>());
  const have = new Set(indices);
  let bytes = bytesOfSegments(indices, total, segSize);
  for (const [i, b] of partials) if (!have.has(i)) bytes += b.size;
  return { bytes, indices, partials };
}

/** Last measured engine stats per item (memory only), kept after a run ends so Diagnostics can report them. */
const lastStats = new Map<string, DownloadStats>();

export function getDownloadStatsSnapshot(): Array<{ itemId: string; name: string; status: DownloadStatus; stats: DownloadStats }> {
  const recs = useDownloadStore.getState().records;
  return [...lastStats.entries()].map(([itemId, stats]) => ({
    itemId,
    name: recs[itemId]?.item.Name ?? itemId,
    status: recs[itemId]?.status ?? 'done',
    stats: recs[itemId]?.stats ?? stats,
  }));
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
          const { bytes: size } = await storedBytes(r.itemId, r.totalBytes, r.segSize);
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
  /** Reason given to pauseDownload (the job unwinds asynchronously; the UI already shows it paused). */
  pauseReason: PauseReason;
  /** Restart the connection pool (drops in-flight requests, keeps stored segments). Set while a pool runs. */
  interrupt: (() => void) | null;
  /** Save the bytes of every half-received segment now (page hidden / frozen: the tab may be killed without a chance to). Set while a pool runs. */
  checkpoint: (() => void) | null;
  restartRequested: boolean;
  /** Epoch ms when the page was hidden/frozen while this job ran (0 = not). */
  backgroundedAt: number;
  lastProgressAt: number;
  variant: DownloadVariant;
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
        if (jobs.get(job.item.Id) === job) jobs.delete(job.item.Id);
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
  for (;;) {
    const live = jobs.get(item.Id);
    if (!live) break;
    if (live.mode === null) {
      if (opts.onProgress) live.listeners.push(opts.onProgress);
      opts.signal?.addEventListener('abort', () => live.ctrl.abort(), { once: true });
      return live.promise;
    }
    // A paused / cancelled job is still unwinding (flushing its write buffer, saving partial segments): let it finish,
    // then start a fresh job that resumes from what it stored. Without this a quick Pause -> Resume did nothing.
    await live.promise.catch(() => undefined);
    if (jobs.get(item.Id) === live) jobs.delete(item.Id);
  }
  const existing = useDownloadStore.getState().records[item.Id];
  if (existing?.status === 'done') return existing;
  const variant: DownloadVariant = opts.variant ?? existing?.variant ?? 'original';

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
    pauseReason: 'user',
    interrupt: null,
    restartRequested: false,
    backgroundedAt: 0,
    checkpoint: null,
    lastProgressAt: Date.now(),
    variant,
  };
  jobs.set(item.Id, job);
  pausedByMediaSession.delete(item.Id);
  const resumable = existing && existing.storage === 'idb' && (existing.status === 'paused' || existing.status === 'error') && (existing.variant ?? 'original') === variant;
  patchRecord(item.Id, {
    item,
    kind,
    variant,
    ...(opts.sidecars ? { sidecars: opts.sidecars } : {}),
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
  pausedByMediaSession.delete(itemId);
  if (!job) {
    const rec = useDownloadStore.getState().records[itemId];
    if (rec && rec.status !== 'done') void removeDownload(itemId);
    return;
  }
  const wasPausing = job.mode === 'pause';
  job.mode = 'cancel';
  job.ctrl.abort();
  if (!job.started) {
    const i = waiting.indexOf(job);
    if (i >= 0) waiting.splice(i, 1);
    jobs.delete(itemId);
    dropRecord(itemId);
    job.reject(abortError());
    void removeDownload(itemId);
    return;
  }
  // The job may already have taken the "paused" exit; make sure the data really goes once it has unwound.
  if (wasPausing) void job.promise.catch(() => undefined).then(() => removeDownload(itemId));
}

/**
 * Pause a queued or running download; stored segments (and the bytes of interrupted segments) are kept and
 * `resumeDownload` continues from them. The UI flips to "paused" immediately; in-flight requests are aborted at once.
 */
export function pauseDownload(itemId: string, reason: PauseReason = 'user'): void {
  const job = jobs.get(itemId);
  if (!job || job.mode) return;
  job.mode = 'pause';
  job.pauseReason = reason;
  if (!job.started) {
    const i = waiting.indexOf(job);
    if (i >= 0) waiting.splice(i, 1);
    jobs.delete(itemId);
    patchRecord(itemId, { status: 'paused', pauseReason: reason, speed: undefined, connections: undefined });
    void persistRecord(itemId, { status: 'paused', pauseReason: reason }).catch(() => undefined);
    job.reject(abortError());
    refreshKeepAlive();
    return;
  }
  lifecycleLog(`pause ${itemId.slice(0, 8)} (${reason})`);
  patchRecord(itemId, { status: 'paused', pauseReason: reason, speed: undefined });
  job.ctrl.abort();
  refreshKeepAlive();
}

export function resumeDownload(itemId: string): void {
  const rec = useDownloadStore.getState().records[itemId];
  if (!rec || (rec.status !== 'paused' && rec.status !== 'error')) return;
  downloadItem(rec.item).catch(() => undefined);
}

/** Downloads paused from the media notification: its Play button resumes exactly these, never ones the user paused in the app. */
const pausedByMediaSession = new Set<string>();

export function pauseAllDownloads(): void {
  for (const id of [...jobs.keys()]) pauseDownload(id, 'user');
}

export function resumeAllDownloads(): void {
  for (const r of Object.values(useDownloadStore.getState().records)) if (r.status === 'paused') resumeDownload(r.itemId);
}

configureKeepAlive({
  pauseAll: () => {
    for (const [id, j] of jobs) {
      if (j.mode) continue;
      pausedByMediaSession.add(id);
      pauseDownload(id, 'user');
    }
    lifecycleLog(`media notification: pause (${pausedByMediaSession.size})`);
  },
  resumeAll: () => {
    const ids = [...pausedByMediaSession];
    pausedByMediaSession.clear();
    lifecycleLog(`media notification: play (${ids.length})`);
    for (const id of ids) resumeDownload(id);
  },
});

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

/** RAM each running pool has reserved (connections x segment + write buffer), so concurrent downloads share one budget. */
const memoryReserved = new Map<string, number>();
function reservedMemoryExcept(id: string): number {
  let n = 0;
  for (const [k, v] of memoryReserved) if (k !== id) n += v;
  return n;
}

/** Segments lost to a suspension, per item (survives the job ending so the resume can count them). */
const requeuedByItem = new Map<string, Set<number>>();

interface RunCtx {
  id: string;
  total: number;
  segSize: number;
  segCount: number;
  done: Set<number>;
  /** Interrupted segments: index -> bytes already received (prefix of the segment). */
  partials: Map<number, Blob>;
  stats: DownloadStats;
}

function newStats(): DownloadStats {
  return {
    path: 'in-page',
    pathNote: '',
    probe: 'not yet',
    requested: getDownloadConnections(),
    effective: 0,
    active: 0,
    waiting: 0,
    maxActive: 0,
    netBytes: 0,
    netBps: 0,
    avgBps: 0,
    runMs: 0,
    idbWrites: 0,
    idbBytes: 0,
    idbBusyMs: 0,
    idbBlockedMs: 0,
    bufferedBytes: 0,
    segSize: 0,
    segCount: 0,
    storedSegments: 0,
    partialBytesRestored: 0,
  };
}

/** Effective parallel connections and why they differ from the setting. Exported for tests / Diagnostics. */
export function effectiveConnections(
  requested: number,
  segmentsLeft: number,
  url: string,
  jobsRunning: number,
  segSize: number = SEGMENT_SIZE,
  budget: number = memoryBudget(),
): { n: number; note?: string; memoryNote?: string } {
  let n = Math.max(1, Math.min(requested, Math.max(1, segmentsLeft)));
  const notes: string[] = [];
  if (n < requested) notes.push(`only ${segmentsLeft} segment${segmentsLeft === 1 ? '' : 's'} left`);
  let plainHttp = false;
  try {
    plainHttp = new URL(url).protocol === 'http:';
  } catch {
    /* ignore */
  }
  if (plainHttp) {
    // Without HTTP/2 the browser opens at most 6 connections to one host; more requests just wait for a free one
    // (and block the app's own API / artwork requests to the same server). Share them between running downloads.
    const budget = Math.max(1, Math.floor(HTTP1_PER_HOST / Math.max(1, jobsRunning)));
    if (n > budget) {
      n = budget;
      notes.push(
        jobsRunning > 1
          ? `the browser allows ${HTTP1_PER_HOST} connections per server over plain http, shared by ${jobsRunning} downloads`
          : `the browser allows at most ${HTTP1_PER_HOST} connections per server over plain http (no HTTP/2)`,
      );
    }
  }
  // Memory budget last: it is a hard cap that applies on top of everything above (reduces connections, never the segment size).
  let memoryNote: string | undefined;
  const memMax = connectionsForBudget(segSize, budget);
  if (n > memMax) {
    n = memMax;
    memoryNote = `limited to ${n} connection${n === 1 ? '' : 's'} by memory budget (${(budget / MiB).toFixed(0)} MiB for ${(segSize / MiB).toFixed(0)} MiB segments)`;
  }
  return { n, note: notes.length ? notes.join('; ') : undefined, memoryNote };
}

async function runJob(job: Job): Promise<DownloadRecord> {
  const { ctrl } = job;
  const id = job.item.Id;
  const key = mediaKey(id);
  // Was there resumable data BEFORE this run? Then nothing in this run may delete it except a cancel or a changed file:
  // a pause, failure or suspension during setup (getItem / probe / artwork) used to wipe every stored segment.
  const before = useDownloadStore.getState().records[id];
  let hadResumable = !!(before && before.storage === 'idb' && before.segSize && before.totalBytes);
  let resumablePersisted = hadResumable;
  /** False until this run knows the file size and what is stored: before that the UI keeps the previous numbers. */
  let measured = false;
  let received = 0;
  let total = 0;
  /** Compatible copies: expected size (a transcode sends no Content-Length). */
  let estimated = 0;
  /** Compatible copies: the transcode's play session (stopped on cancel / failure). */
  let compatSession: string | null = null;
  let connections = 1;
  let inPool = false;
  let stallRestarts = 0;
  const samples: Array<[number, number]> = [];
  let speed = 0;
  const stats = newStats();
  const runStart = performance.now();
  lastStats.set(id, stats);

  const emit = () => {
    const now = performance.now();
    samples.push([now, stats.netBytes]);
    while (samples.length > 2 && now - samples[0]![0] > 4000) samples.shift();
    const first = samples[0]!;
    speed = now - first[0] > 0 ? ((stats.netBytes - first[1]) / (now - first[0])) * 1000 : 0;
    stats.netBps = speed;
    stats.runMs = now - runStart;
    stats.avgBps = stats.runMs > 0 ? (stats.netBytes / stats.runMs) * 1000 : 0;
    const fraction = total > 0 ? Math.min(1, received / total) : estimated > 0 ? Math.min(0.99, received / estimated) : 0;
    const rec = useDownloadStore.getState().records[id];
    // After a pause the record already says "paused": keep the bar, drop the live numbers.
    if (!measured || (rec && rec.status === 'paused' && job.mode)) patchRecord(id, { stats: { ...stats } });
    else patchRecord(id, { size: received, totalBytes: total || undefined, progress: fraction, speed, connections, stats: { ...stats } });
    for (const l of job.listeners) l(fraction);
    refreshKeepAlive();
  };
  const timer = setInterval(() => {
    emit();
    // Stall watchdog: visible, online, pool running, not paused, no byte for STALL_MS => drop the connections and re-queue.
    // A server transcode may pause while it works on a hard part: give compatible copies more time.
    if (inPool && !job.mode && !suspendReason() && Date.now() - job.lastProgressAt > (job.variant === 'compatible' ? 4 * STALL_MS : STALL_MS)) {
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

  /** Verify what is stored, then mark the download done. A failed check throws (the catch below keeps resumable data). */
  const finish = async (o: {
    item: BaseItemDto;
    kind: DownloadKind;
    hasImage: boolean;
    segSize: number;
    segCount: number;
    layout: SegmentLayout;
    mime: string;
    container: string | undefined;
    compat: CompatSnapshot | undefined;
    variant: DownloadVariant;
  }): Promise<DownloadRecord> => {
    if (ctrl.signal.aborted) throw abortError();
    clearInterval(timer);
    if (!total) total = received;
    received = total;
    stats.storedSegments = o.segCount;
    emit();
    patchRecord(id, { speed: undefined, connections: undefined });
    void dbDeletePartials(id).catch(() => undefined);

    const verify = await verifyStoredMedia({ itemId: id, storage: 'idb', segSize: o.segSize, segCount: o.segCount, totalBytes: total, size: total, container: o.container, layout: o.layout });
    if (!verify.ok) {
      // Damaged pieces of a ranged download are dropped so Retry fetches exactly those (and the missing ones) again.
      if (o.layout === 'ranged') for (const i of verify.badSegments) await dbDeleteSegment(id, i).catch(() => undefined);
      lifecycleLog(`verify FAILED ${id.slice(0, 8)}: ${verify.problems.join(' ')}`);
      patchRecord(id, { verify });
      throw new Error(`Download check failed: ${verify.problems[0] ?? 'stored data is incomplete'} ${o.layout === 'ranged' ? 'Retry downloads the missing parts.' : 'Retry downloads it again.'}`);
    }
    if (verify.warnings.length) lifecycleLog(`verify ${id.slice(0, 8)}: ${verify.warnings.join(' ')}`);

    const record: DownloadRecord = {
      itemId: id,
      item: o.item,
      size: total,
      downloadedAt: new Date().toISOString(),
      status: 'done',
      progress: 1,
      kind: o.kind,
      mimeType: o.mime,
      container: o.container,
      totalBytes: total,
      hasImage: o.hasImage,
      storage: 'idb',
      segSize: o.segSize,
      segCount: o.segCount,
      layout: o.layout,
      variant: o.variant,
      compat: o.compat,
      verify,
      ...(o.variant === 'compatible' ? { estimatedBytes: estimated || undefined } : {}),
      embeddedAudioIndex: o.kind === 'video' ? playingAudioIndex(o.item.MediaSources?.[0], o.variant) : undefined,
      // Sidecars chosen when the download started are fetched now that the file is complete (./sidecars.ts).
      sidecars: useDownloadStore.getState().records[id]?.sidecars,
    };
    await dbPut('downloads', record);
    patchRecord(id, { ...record, speed: undefined, connections: undefined, stats: { ...stats } });
    for (const l of job.listeners) l(1);
    void useDownloadStore.getState().refreshStorage();
    return record;
  };

  try {
    if (job.mode) throw abortError();
    patchRecord(id, { status: 'downloading', pauseReason: undefined });
    if (!hadResumable) {
      // Segments in IndexedDB without a usable in-memory record (e.g. a row restored by an older build): protect them too.
      hadResumable = (await dbSegmentIndices(id).catch(() => [] as number[])).length > 0 && before?.storage === 'idb';
      resumablePersisted = hadResumable;
    }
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
    // Will the stored file play offline here? Decided from the item's streams (./compat.ts), kept with the record.
    const compatReport = kind === 'video' ? analyzeCompat(source) : null;
    const compat: CompatSnapshot | undefined = compatReport
      ? { verdict: compatReport.verdict, summary: compatReport.summary, reasons: compatReport.reasons, notes: compatReport.notes }
      : undefined;
    if (compat) patchRecord(id, { compat });

    if (job.variant === 'compatible' && kind === 'video') {
      // Compatible copy: a progressive transcode/remux by the server. One connection, no Content-Length, no Range, so
      // nothing of an earlier attempt can be reused (a transcode is not byte-identical between runs).
      const plan = compatReport?.plan ?? {
        params: { Static: false, Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', AllowVideoStreamCopy: true, AllowAudioStreamCopy: true, EnableAutoStreamCopy: true, TranscodingMaxAudioChannels: 2, Context: 'Static' },
        estimatedBytes: expected,
        heavy: false,
      };
      const playSessionId = newSessionId();
      const curl = api.url(`/Videos/${id}/stream.mp4`, {
        ...plan.params,
        MediaSourceId: source?.Id,
        DeviceId: api.deviceId,
        PlaySessionId: playSessionId,
        ...api.tokenQuery(),
      });
      await dbDeleteSegments(id).catch(() => undefined);
      hadResumable = false;
      resumablePersisted = false;
      estimated = plan.estimatedBytes;
      total = 0;
      received = 0;
      measured = true;
      connections = 1;
      stats.path = 'single-stream';
      stats.pathNote = `Compatible copy: server ${plan.heavy ? 're-encodes the video' : 'converts audio / repackages'}; one connection, not resumable`;
      stats.probe = 'not used (server transcode)';
      stats.effective = 1;
      const hasImage = await storeArtwork(item, ctrl.signal);
      patchRecord(id, {
        item,
        hasImage,
        kind,
        container: 'mp4',
        mimeType: 'video/mp4',
        variant: 'compatible',
        estimatedBytes: estimated || undefined,
        playSessionId,
        totalBytes: undefined,
        size: 0,
        progress: 0,
        storage: 'idb',
        layout: 'stream',
        segSize: SEQ_SEGMENT,
      });
      if (estimated) await assertSpace(estimated);
      compatSession = playSessionId;
      const res = await fetch(curl, fetchOpts(null, ctrl.signal));
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined);
        throw new Error(
          res.status === 401 || res.status === 403
            ? `The server refused to convert this video (${res.status}). In Jellyfin, the user needs "Allow video playback that requires transcoding".`
            : `Server returned ${res.status} for the compatible copy`,
        );
      }
      const cct = res.headers.get('content-type');
      if (cct && /json|html|text\//i.test(cct)) throw new Error('Server did not return media for the compatible copy');
      inPool = true;
      let n: number;
      try {
        n = await streamToSegments(id, res, ctrl.signal, stats, (b) => {
          received += b;
          stats.netBytes += b;
          job.lastProgressAt = Date.now();
        });
      } finally {
        inPool = false;
      }
      total = received;
      const done = await finish({ item, kind, hasImage, segSize: SEQ_SEGMENT, segCount: n, layout: 'stream', mime: 'video/mp4', container: 'mp4', compat, variant: 'compatible' });
      compatSession = null;
      return done;
    }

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
    const contentRange = probe.headers.get('content-range');
    if (probe.status === 206) {
      const m = /\/(\d+)\s*$/.exec(contentRange ?? '');
      total = m ? Number(m[1]) : expected;
      ranged = total >= RANGED_MIN_TOTAL;
      void probe.body?.cancel().catch(() => undefined);
      if (!total) total = Number(probe.headers.get('content-length')) || 0;
      stats.probe = `206 ${contentRange ?? '(no Content-Range header exposed)'}${m ? '' : `, size from metadata ${expected}`}`;
      if (!ranged) stats.fallback = `file is small (${total} bytes): one connection`;
    } else {
      total = Number(probe.headers.get('content-length')) || expected || 0;
      seqResponse = probe; // server ignored Range: this response is the whole file, stream it
      stats.probe = `${probe.status} (Range ignored by the server)`;
      stats.fallback = 'server does not honour Range requests: one streaming connection, not resumable';
    }

    const prev = useDownloadStore.getState().records[id];
    const sameFile = !!(prev?.storage === 'idb' && prev.segSize && prev.totalBytes === total);
    if (hadResumable && !ranged && sameFile && total >= RANGED_MIN_TOTAL) {
      // Range worked before for this file: a one-off 200 must not throw away what is stored. Keep it, report, retry later.
      throw new Error('The server ignored a Range request this time. Stored data was kept; tap Retry.');
    }
    let resumeFrom = ranged && sameFile ? prev : undefined;
    if (!resumeFrom) {
      if (hadResumable) lifecycleLog(`${id.slice(0, 8)}: file size changed or no Range: discarding stored segments`);
      await dbDeleteSegments(id).catch(() => undefined);
    }

    // A resumed job keeps the segment size it was CREATED with (stored in its record: 8 MiB for jobs from older builds);
    // only a new job gets the current default. Index math, partial segments and Background Fetch ids all follow it.
    const segSize = resumeFrom?.segSize ?? (ranged ? pickSegmentSize(total, stats.requested) : SEQ_SEGMENT);
    const segCount = ranged ? Math.ceil(total / segSize) : 0;
    const found = resumeFrom ? await storedBytes(id, total, segSize) : { bytes: 0, indices: [] as number[], partials: new Map<number, Blob>() };
    const stored = new Set(found.indices.filter((i) => i < segCount));
    const partials = new Map([...found.partials].filter(([i, b]) => i < segCount && !stored.has(i) && b.size > 0));
    received = bytesOfSegments(stored, total, segSize);
    for (const b of partials.values()) received += b.size;
    stats.partialBytesRestored = [...partials.values()].reduce((n, b) => n + b.size, 0);
    if (resumeFrom) {
      lifecycleLog(
        `resume ${id.slice(0, 8)}: ${stored.size}/${segCount} segments already stored` +
          (partials.size ? `, ${partials.size} partial (${(stats.partialBytesRestored / MiB).toFixed(1)} MiB)` : ''),
      );
    }
    resumeFrom = undefined;
    stats.segSize = segSize;
    stats.segCount = segCount;
    stats.storedSegments = stored.size;
    measured = true;

    await assertSpace(total ? total - received : 0);

    const hasImage = await storeArtwork(item, ctrl.signal);
    patchRecord(id, { item, hasImage, container, kind, mimeType: mime, totalBytes: total || undefined, ...(job.mode ? {} : { size: received }) });

    let finalSegCount: number;
    if (ranged) {
      // Memory budget shared by every running download: what the other jobs already reserved is not available here.
      const budget = memoryBudget();
      const available = Math.max(0, budget - reservedMemoryExcept(id));
      const eff = effectiveConnections(stats.requested, segCount - stored.size, url, running, segSize, available);
      connections = eff.n;
      stats.effective = eff.n;
      stats.clampNote = eff.note;
      stats.memoryNote = eff.memoryNote;
      stats.memoryBudget = budget;
      stats.writeBufferLimit = writeBufferLimit(segSize, eff.n, available);
      patchRecord(id, { storage: 'idb', segSize, segCount, connections });
      await persistRecord(id, {
        status: job.mode ? 'paused' : 'downloading',
        pauseReason: job.mode ? job.pauseReason : undefined,
        storage: 'idb',
        segSize,
        segCount,
        totalBytes: total,
        mimeType: mime,
      });
      resumablePersisted = true;
      if (job.mode) throw abortError();
      const ctx: RunCtx = { id, total, segSize, segCount, done: stored, partials, stats };
      let viaBg = false;
      if (total >= BG_MIN_TOTAL && stored.size < segCount) {
        const bgm = await backgroundFetchManager();
        if (bgm) {
          stats.path = 'background-fetch';
          stats.pathNote = 'Background Fetch (enabled by a passed Diagnostics test). The browser schedules the requests; Chrome runs at most 2 at a time, whatever the connections setting.';
          stats.effective = Math.min(2, segCount - stored.size);
          stats.clampNote = 'Chrome Background Fetch runs at most 2 requests at once';
          connections = stats.effective;
          try {
            viaBg = await runViaBackgroundFetch(job, ctx, bgm, url, item.Name ?? 'media', (abs) => {
              stats.netBytes += Math.max(0, abs - received);
              received = abs;
            });
          } catch (e) {
            if (isAbort(e) || ctrl.signal.aborted) throw e;
            lifecycleLog(`background fetch unusable: ${describeError(e)}`);
          }
          if (!viaBg) {
            stats.fallback = 'Background Fetch failed: switched to the in-page downloader';
            stats.effective = eff.n;
            stats.clampNote = eff.note;
            connections = eff.n;
            stats.memoryNote = eff.memoryNote;
          }
        }
      }
      if (!viaBg) {
        stats.path = 'in-page';
        stats.pathNote = `${segCount} segments of ${(segSize / MiB).toFixed(0)} MiB`;
        inPool = true;
        memoryReserved.set(id, connections * segSize + (stats.writeBufferLimit ?? segSize));
        try {
          await runPool(
            job,
            ctx,
            url,
            fetchOpts,
            connections,
            (n) => {
              received += n;
              stats.netBytes += n;
              job.lastProgressAt = Date.now();
            },
            (n) => {
              received -= n; // bytes of a failed attempt that could not be kept are taken back
            },
            (n, why) => {
              connections = n;
              stats.effective = n;
              stats.fallback = why;
            },
          );
        } finally {
          inPool = false;
          memoryReserved.delete(id);
        }
      }
      finalSegCount = segCount;
    } else {
      // No Range support (or tiny file): one streaming connection, cut into segments as it arrives. Not resumable.
      stats.path = 'single-stream';
      stats.pathNote = 'One streaming connection (no Range support or small file)';
      stats.effective = 1;
      connections = 1;
      const res = seqResponse ?? (await fetch(url, fetchOpts(null, ctrl.signal)));
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      inPool = true;
      try {
        finalSegCount = await streamToSegments(id, res, ctrl.signal, stats, (n) => {
          received += n;
          stats.netBytes += n;
          job.lastProgressAt = Date.now();
        });
      } finally {
        inPool = false;
      }
      if (!total) total = received;
    }
    return await finish({
      item,
      kind,
      hasImage,
      segSize,
      segCount: finalSegCount,
      layout: ranged ? 'ranged' : 'stream',
      mime,
      container,
      compat,
      variant: 'original',
    });
  } catch (err) {
    clearInterval(timer);
    if (compatSession) void api.stopEncoding(compatSession).catch(() => undefined);
    stats.active = 0;
    stats.waiting = 0;
    stats.runMs = performance.now() - runStart;
    const aborted = isAbort(err) || ctrl.signal.aborted;
    // A failure while the page is hidden / offline (e.g. the probe died when the screen turned off) is a suspension.
    const suspend = err instanceof SuspendError ? err : !aborted && suspendReason() ? new SuspendError(suspendReason()!) : null;
    const live = { speed: undefined, connections: undefined, stats: { ...stats } };

    if ((job.mode === 'pause' && aborted) || suspend) {
      const reason: PauseReason = suspend ? suspend.reason : job.pauseReason;
      if (suspend) {
        lifecycleCounters.autoPauses++;
        lifecycleLog(`auto-pause ${id.slice(0, 8)}: ${suspend.reason}`);
      }
      if (resumablePersisted) {
        // Truthful size: what is really stored (complete + partial segments), not what was in flight.
        const rec = useDownloadStore.getState().records[id];
        const t = rec?.totalBytes ?? total;
        const seg = rec?.segSize;
        const sb = t && seg ? (await storedBytes(id, t, seg)).bytes : rec?.size ?? 0;
        patchRecord(id, { status: 'paused', pauseReason: reason, error: undefined, size: sb, progress: t ? Math.min(1, sb / t) : 0, ...live });
        await persistRecord(id, { status: 'paused', pauseReason: reason }).catch(() => undefined);
      } else {
        // Nothing was stored before and nothing resumable yet (probe / no Range support): restart on resume.
        await Promise.allSettled([dbDeleteSegments(id), dbDelete('downloads', id)]);
        patchRecord(id, { status: 'paused', pauseReason: reason, size: 0, progress: 0, ...live });
      }
      throw abortError();
    }

    if (aborted && !(err instanceof Error && err.message === 'Download stalled')) {
      await rollback(id, key);
      dropRecord(id);
      lastStats.delete(id);
      throw abortError();
    }

    const message = describeError(err);
    if (resumablePersisted) {
      // Keep the stored segments: "Retry" resumes instead of starting over.
      const rec = useDownloadStore.getState().records[id];
      const t = rec?.totalBytes ?? total;
      const sb = t && rec?.segSize ? (await storedBytes(id, t, rec.segSize)).bytes : rec?.size ?? 0;
      patchRecord(id, { status: 'error', error: message, size: sb, progress: undefined, ...live });
      await persistRecord(id, { status: 'error', error: message }).catch(() => undefined);
    } else {
      await rollback(id, key);
      patchRecord(id, { status: 'error', error: message, size: 0, progress: undefined, ...live });
    }
    throw new Error(message);
  }
}

function newSessionId(): string {
  try {
    return crypto.randomUUID().replace(/-/g, '');
  } catch {
    return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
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

/* ------------------------------------------------------------------ write buffer (network reading decoupled from IndexedDB) */

/**
 * Bounded, single-writer buffer between the network readers and IndexedDB. A reader hands over a finished segment and
 * immediately starts its next request; the writer commits everything queued in ONE transaction (IndexedDB serialises
 * readwrite transactions on a store anyway). Readers only wait when more than `limit` bytes are pending, i.e. when
 * storage really cannot keep up; that waiting time is measured (stats.idbBlockedMs).
 */
class SegmentWriter {
  private queue: Array<{ index: number; blob: Blob }> = [];
  private pending = 0;
  private inflight = 0;
  private waiters: Array<() => void> = [];
  error: unknown = null;

  constructor(
    private readonly id: string,
    private readonly limit: number,
    private readonly stats: DownloadStats,
    private readonly onCommitted: (index: number) => void,
  ) {}

  /** Resolves once the segment is accepted into the buffer (not yet on disk). */
  async push(index: number, blob: Blob): Promise<void> {
    if (this.error) throw this.error;
    if (this.pending > 0 && this.pending + blob.size > this.limit) {
      const t0 = performance.now();
      while (this.pending > 0 && this.pending + blob.size > this.limit && !this.error) {
        await new Promise<void>((r) => this.waiters.push(r));
      }
      this.stats.idbBlockedMs += performance.now() - t0;
      if (this.error) throw this.error;
    }
    this.queue.push({ index, blob });
    this.pending += blob.size;
    this.stats.bufferedBytes = this.pending;
    this.pump();
  }

  /**
   * Keep up to WRITE_PIPELINE transactions queued in IndexedDB: it runs them one after another anyway, but the next one
   * is already waiting when the previous commits, so storage never idles on a JS round trip.
   */
  private pump(): void {
    while (!this.error && this.inflight < WRITE_PIPELINE && this.queue.length) {
      const batch = this.queue.splice(0, WRITE_BATCH);
      const bytes = batch.reduce((n, r) => n + r.blob.size, 0);
      this.inflight++;
      const t0 = performance.now();
      void dbPutSegments(this.id, batch)
        .then(
          () => {
            // Busy time = wall time with at least one write outstanding (overlapping writes are not double counted).
            const now = performance.now();
            this.stats.idbBusyMs += now - Math.max(t0, this.lastDone);
            this.lastDone = now;
            this.stats.idbWrites += batch.length;
            this.stats.idbBytes += bytes;
            for (const r of batch) this.onCommitted(r.index);
          },
          (e: unknown) => {
            this.error ??= e;
          },
        )
        .finally(() => {
          this.inflight--;
          this.pending -= bytes;
          this.stats.bufferedBytes = this.pending;
          this.wake();
          this.pump();
        });
    }
  }

  private lastDone = 0;

  private wake(): void {
    const w = this.waiters.splice(0, this.waiters.length);
    for (const f of w) f();
  }

  /** Wait until everything accepted so far is committed (or the writer failed). */
  async flush(): Promise<void> {
    while (this.inflight > 0 || (this.queue.length && !this.error)) {
      if (!this.inflight) this.pump();
      await new Promise<void>((r) => this.waiters.push(r));
    }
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
  setConnections: (n: number, why: string) => void,
): Promise<void> {
  const { id, total, segSize, segCount, done, partials, stats } = ctx;
  const outer = job.ctrl.signal;
  const requeued = requeuedByItem.get(id) ?? new Set<number>();
  requeuedByItem.set(id, requeued);
  let limit = connections;
  // Write buffer: room for finished segments (about one per connection, as the old engine held), but bounded by the
  // memory budget minus what the connections themselves hold (see writeBufferLimit); beyond that readers wait for storage.
  const writer = new SegmentWriter(id, stats.writeBufferLimit ?? Math.max(WRITE_BUFFER_MIN, connections * segSize), stats, (index) => {
    done.add(index);
    partials.delete(index);
    stats.storedSegments = done.size;
    if (requeued.delete(index)) lifecycleCounters.resumedSegments++;
  });
  const segLen = (i: number) => Math.min(total, (i + 1) * segSize) - i * segSize;
  /** Checkpoint functions of the segments being received right now (see Job.checkpoint). */
  const liveSegments = new Set<() => void>();

  for (;;) {
    // Segments already handed to the writer count as taken (they are committed before the pool returns).
    const inBuffer = new Set<number>();
    const queue: number[] = [];
    for (let i = 0; i < segCount; i++) if (!done.has(i)) queue.push(i);
    if (!queue.length) {
      await writer.flush();
      if (writer.error) throw writer.error;
      return;
    }
    const attempt = new AbortController();
    const onOuter = () => attempt.abort();
    if (outer.aborted) attempt.abort();
    else outer.addEventListener('abort', onOuter, { once: true });
    job.interrupt = () => {
      job.restartRequested = true;
      attempt.abort();
    };
    job.checkpoint = () => {
      for (const save of [...liveSegments]) save();
    };

    const worker = async (wid: number): Promise<void> => {
      while (queue.length) {
        if (wid >= limit) return; // concurrency was reduced: this worker retires
        if (attempt.signal.aborted) throw abortError();
        const index = queue.shift()!;
        if (done.has(index) || inBuffer.has(index)) continue;
        const start = index * segSize;
        const end = start + segLen(index) - 1;
        for (let tryNo = 0; ; tryNo++) {
          const prefix = partials.get(index);
          const have = prefix && prefix.size < segLen(index) ? prefix.size : 0;
          // Bytes of this segment before `chunks`: the saved prefix, or (after a checkpoint) everything received so far
          // as one disk-backed Blob, so the chunk list can be dropped and the checkpoint does not double the RAM.
          let carried: Blob | null = have && prefix ? prefix : null;
          const chunks: BlobPart[] = [];
          let got = 0;
          let checkpointedGot = 0;
          let streaming = false;
          const bytesSoFar = (): Blob => new Blob(carried ? [carried, ...chunks] : chunks);
          const checkpoint = (): void => {
            if (!streaming || got - checkpointedGot < MIN_PARTIAL || inBuffer.has(index)) return;
            const blob = bytesSoFar();
            carried = blob;
            chunks.length = 0;
            checkpointedGot = got;
            void dbPutPartial(id, index, blob).catch(() => undefined);
          };
          try {
            if (writer.error) throw writer.error;
            stats.waiting++;
            let res: Response;
            try {
              res = await fetch(url, fetchOpts(`bytes=${start + have}-${end}`, attempt.signal));
            } finally {
              stats.waiting--;
            }
            if (res.status !== 206) {
              void res.body?.cancel().catch(() => undefined);
              throw new Error(res.status === 200 ? 'Server stopped honouring Range requests' : `Server returned ${res.status}`);
            }
            const m = /bytes (\d+)-/.exec(res.headers.get('content-range') ?? '');
            if (m && Number(m[1]) !== start + have) throw new Error('Server returned the wrong byte range');
            const reader = res.body!.getReader();
            streaming = true;
            liveSegments.add(checkpoint);
            stats.active++;
            stats.maxActive = Math.max(stats.maxActive, stats.active);
            for (;;) {
              const { done: d, value } = await reader.read();
              if (d) break;
              chunks.push(value);
              got += value.byteLength;
              addBytes(value.byteLength);
            }
            stats.active--;
            streaming = false;
            liveSegments.delete(checkpoint);
            if (have + got !== segLen(index)) throw new Error(`Short segment (${have + got} of ${segLen(index)} bytes)`);
            inBuffer.add(index);
            // Hand over and go straight to the next request: the network does not wait for IndexedDB.
            await writer.push(index, bytesSoFar());
            break;
          } catch (err) {
            liveSegments.delete(checkpoint);
            if (streaming) stats.active--;
            // Keep what arrived (a valid prefix of the segment) unless the download is being cancelled.
            let kept = false;
            if (got >= MIN_PARTIAL && job.mode !== 'cancel' && !writer.error && !inBuffer.has(index)) {
              const blob = bytesSoFar();
              try {
                await dbPutPartial(id, index, blob);
                partials.set(index, blob);
                kept = true;
              } catch {
                /* storage full / closed: the bytes are simply fetched again */
              }
            }
            if (!kept) subBytes(got);
            if (attempt.signal.aborted || outer.aborted) {
              queue.unshift(index);
              throw err;
            }
            if (isQuotaError(err) || err === writer.error) throw err;
            const why = suspendReason();
            if (why) {
              lifecycleCounters.abortedWhileHidden++;
              requeued.add(index);
              lifecycleLog(`segment ${index} interrupted while ${why}${kept ? ' (received bytes kept)' : ''}`);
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
              setConnections(1, `repeated segment failures (${describeError(err)}): fell back to 1 connection`);
              lifecycleLog('repeated segment failures: falling back to 1 connection');
            }
            await sleep(400 * 3 ** tryNo + Math.random() * 200, attempt.signal);
          }
        }
      }
    };

    // Run every worker to the end (allSettled): on an abort each one saves its partial segment before we report back,
    // so a pause is complete (and a cancel's cleanup cannot race a late write) when this function returns.
    let firstErr: unknown = null;
    const results = await Promise.allSettled(
      Array.from({ length: connections }, (_, w) =>
        worker(w).catch((e) => {
          if (!firstErr || (isAbort(firstErr) && !isAbort(e))) firstErr = e;
          attempt.abort();
          throw e;
        }),
      ),
    );
    outer.removeEventListener('abort', onOuter);
    job.interrupt = null;
    job.checkpoint = null;
    // Commit what is already buffered, also on pause / suspension: finished segments are never thrown away.
    await writer.flush();
    if (!results.some((r) => r.status === 'rejected')) {
      if (writer.error) throw writer.error;
      continue; // loop re-checks: everything done -> return
    }
    if (outer.aborted) throw abortError();
    if (writer.error) throw writer.error;
    const errs = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
    const suspend = errs.find((e) => e instanceof SuspendError);
    if (suspend) throw suspend;
    if (job.restartRequested || errs.some((e) => e instanceof RestartSignal)) {
      job.restartRequested = false;
      job.backgroundedAt = 0;
      continue;
    }
    // The first real (non-abort) error is the cause; AbortErrors were caused by aborting the siblings.
    throw errs.find((e) => !isAbort(e)) ?? firstErr;
  }
}

/** Single-connection fallback: stream the body into SEQ_SEGMENT (8 MiB) segments. */
async function streamToSegments(id: string, res: Response, signal: AbortSignal, stats: DownloadStats, addBytes: (n: number) => void): Promise<number> {
  await dbDeleteSegments(id);
  const put = async (index: number, blob: Blob) => {
    const t0 = performance.now();
    await dbPutSegment(id, index, blob);
    stats.idbBusyMs += performance.now() - t0;
    stats.idbWrites++;
    stats.idbBytes += blob.size;
  };
  if (!res.body) {
    const blob = await res.blob();
    addBytes(blob.size);
    await put(0, blob);
    return 1;
  }
  const reader = res.body.getReader();
  let chunks: Uint8Array[] = [];
  let bytes = 0;
  let index = 0;
  stats.active = 1;
  stats.maxActive = 1;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
      addBytes(value.byteLength);
      if (bytes >= SEQ_SEGMENT) {
        await put(index++, new Blob(chunks as BlobPart[]));
        chunks = [];
        bytes = 0;
      }
    }
  } catch (err) {
    const why = suspendReason();
    if (!signal.aborted && why) throw new SuspendError(why);
    throw err;
  } finally {
    stats.active = 0;
  }
  if (bytes > 0 || index === 0) await put(index++, new Blob(chunks as BlobPart[]));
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
  // Sidecar tracks being made (local extraction / server request) count as downloads for the keep-alive too.
  active += sidecarActivity.active;
  sum += sidecarActivity.progress;
  updateKeepAlive({ active, progress: active ? sum / active : 0, speed });
}

/** Running sidecar jobs (./sidecars.ts) and the sum of their progress: keep-alive + wake lock like the downloads. */
let sidecarActivity = { active: 0, progress: 0 };
export function setSidecarActivity(active: number, progress: number): void {
  const changed = active !== sidecarActivity.active;
  sidecarActivity = { active, progress };
  refreshKeepAlive();
  if (changed) void updateWakeLock();
}

let wakeLock: WakeLockSentinel | null = null;

/** Screen Wake Lock while a download runs and the page is visible (released automatically when the screen turns off). */
async function updateWakeLock(): Promise<void> {
  if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
  const want = running + sidecarActivity.active > 0 && document.visibilityState === 'visible';
  try {
    if (want && !wakeLock) {
      const s = await navigator.wakeLock.request('screen');
      wakeLock = s;
      s.addEventListener('release', () => {
        if (wakeLock === s) wakeLock = null;
      });
      if (running + sidecarActivity.active === 0) {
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
  for (const j of jobs.values()) {
    if (j.started && !j.backgroundedAt) j.backgroundedAt = Date.now();
    // 32 MiB segments take minutes on a slow link: if the tab is killed while hidden, the half-received ones must not be lost.
    if (j.started && !j.mode) j.checkpoint?.();
  }
  void updateWakeLock();
}

function onReturn(why: string): void {
  if (document.visibilityState === 'hidden') return;
  if (why === 'visible' || why === 'resume') lifecycleLog(`page ${why} (running jobs: ${running})`);
  void updateWakeLock();
  const now = Date.now();
  let any = false;
  for (const j of jobs.values()) {
    if (j.started && j.backgroundedAt && !j.mode) {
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
  sidecarAbort?.(itemId);
  await Promise.allSettled([dbDelete('downloads', itemId), dbDelete('images', itemId), dbDeleteSegments(itemId), dbDeleteTracks(itemId)]);
  dropRecord(itemId);
  lastStats.delete(itemId);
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

export type OpenBlobResult = { ok: true; blob: Blob; rec: DownloadRecord; parts: number } | { ok: false; reason: string; rec?: DownloadRecord };

/**
 * The downloaded media as ONE Blob, without copying a byte: new-format items are `new Blob(segmentBlobs)` (the parts
 * are disk-backed IndexedDB blobs, so the result only references them); legacy items are the Cache API body (also
 * disk-backed). Hand it to `URL.createObjectURL` and a media element: that references the same data too.
 *
 * Never `fetch(blobUrl).blob()` / `.arrayBuffer()` it: that COPIES the whole file into the browser's blob storage,
 * which Chrome caps (Android: 6% of the disk, 1% of RAM in memory); a 4 GB film then fails with "Failed to fetch" before
 * playback starts (measured, see DOWNLOADS.md).
 *
 * Missing or short data is reported (`ok: false`), never deleted: only the user removes a download.
 */
export async function getDownloadBlob(itemId: string): Promise<OpenBlobResult> {
  await hydrate();
  const rec = useDownloadStore.getState().records[itemId];
  if (!rec) return { ok: false, reason: 'Not downloaded on this device.' };
  if (rec.status !== 'done') return { ok: false, reason: `The download is not finished (${rec.status}).`, rec };
  try {
    if (rec.storage === 'idb') {
      const parts = await dbGetSegmentBlobs(itemId);
      const bytes = parts.reduce((n, b) => n + b.size, 0);
      const expected = rec.totalBytes ?? rec.size;
      if ((rec.segCount !== undefined && parts.length !== rec.segCount) || (expected && bytes !== expected)) {
        return {
          ok: false,
          reason: `The stored file is incomplete: ${parts.length} of ${rec.segCount ?? '?'} parts, ${bytes} of ${expected} bytes. The browser may have cleared part of it (storage pressure), or the download was damaged. Downloads > Details > Repair fetches the missing parts again.`,
          rec,
        };
      }
      return { ok: true, blob: new Blob(parts, { type: rec.mimeType ?? '' }), rec, parts: parts.length };
    }
    const cache = await openCache();
    const res = await cache.match(mediaKey(itemId));
    if (!res) return { ok: false, reason: 'The stored file is missing (the browser may have cleared it to free space). Delete it and download it again.', rec };
    const blob = await res.blob(); // Cache API bodies are disk-backed: this does not copy the data
    return { ok: true, blob: blob.type || !rec.mimeType ? blob : blob.slice(0, blob.size, rec.mimeType), rec, parts: 1 };
  } catch (err) {
    return { ok: false, reason: `Could not open the stored file: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`, rec };
  }
}

/**
 * Object URL for the downloaded media bytes (usable as <audio>/<video> src), or null if not downloaded / not openable.
 * Built from `getDownloadBlob` (no copy). Cached per id and revoked by `removeDownload`. Used by the music player; the
 * video player creates its own URL from `getDownloadBlob` so it can revoke it.
 */
export async function getDownloadBlobUrl(itemId: string): Promise<string | null> {
  const cached = blobUrls.get(itemId);
  if (cached) return cached;
  const pending = blobPending.get(itemId);
  if (pending) return pending;
  const p = (async () => {
    try {
      const r = await getDownloadBlob(itemId);
      if (!r.ok) {
        if (r.rec) console.warn('[offline] cannot open download', itemId, r.reason);
        return null;
      }
      const url = URL.createObjectURL(r.blob);
      blobUrls.set(itemId, url);
      return url;
    } finally {
      blobPending.delete(itemId);
    }
  })();
  blobPending.set(itemId, p);
  return p;
}

/** Persist extra facts on a COMPLETED download (verification, last playback attempt). No-op for other states. */
export async function updateDoneRecord(itemId: string, patch: Pick<Partial<DownloadRecord>, 'verify' | 'lastPlayback' | 'compat'>): Promise<void> {
  const rec = useDownloadStore.getState().records[itemId];
  if (!rec || rec.status !== 'done') return;
  patchRecord(itemId, patch);
  await persistRecord(itemId).catch(() => undefined);
}

/**
 * Replace the sidecar list of a record (any status: a download in progress carries the tracks chosen for it).
 * `persist` false = live UI update only (progress). Returns false when the record no longer exists (removed).
 */
export async function setSidecars(itemId: string, update: (prev: SidecarInfo[]) => SidecarInfo[], persist = true): Promise<boolean> {
  const rec = useDownloadStore.getState().records[itemId];
  if (!rec) return false;
  patchRecord(itemId, { sidecars: update(rec.sidecars ?? []) });
  if (persist) {
    const live = useDownloadStore.getState().records[itemId];
    if (!live) return false;
    const row: DownloadRecord = { ...live, sidecars: live.sidecars?.map(({ progress: _p, live: _l, ...rest }) => rest) };
    delete row.speed;
    delete row.connections;
    delete row.stats;
    // A running download persists its own row; a done one is written here.
    if (live.status === 'done' || live.status === 'paused' || live.status === 'error' || live.status === 'queued' || live.status === 'downloading') {
      await dbPut('downloads', row).catch(() => undefined);
    }
  }
  return true;
}

/** Hook for ./sidecars.ts: stop a running sidecar download of an item that is being removed. */
let sidecarAbort: ((itemId: string) => void) | null = null;
export function onRemoveAbortSidecars(fn: (itemId: string) => void): void {
  sidecarAbort = fn;
}

/**
 * Repair a completed download whose check failed: drop the damaged segments and resume it, so only the missing /
 * damaged parts are fetched again (ranged downloads only; others must be downloaded again). User action only.
 */
export async function repairDownload(itemId: string): Promise<string> {
  await hydrate();
  const rec = useDownloadStore.getState().records[itemId];
  if (!rec || rec.status !== 'done') return 'Nothing to repair.';
  const verify = await verifyDownload(itemId);
  if (!verify || verify.ok) return 'The stored data is complete: nothing to repair.';
  const ranged = rec.storage === 'idb' && !!rec.segSize && !!rec.totalBytes && (rec.layout ?? (verify.badSegments.length || verify.missingSegments.length ? 'ranged' : 'stream')) === 'ranged' && rec.variant !== 'compatible';
  if (!ranged) return 'This download cannot be repaired piece by piece: delete it and download it again.';
  for (const i of verify.badSegments) await dbDeleteSegment(itemId, i).catch(() => undefined);
  revokeBlobUrl(itemId);
  patchRecord(itemId, { status: 'error', error: 'Repairing: downloading the missing parts', layout: 'ranged' });
  await persistRecord(itemId);
  resumeDownload(itemId);
  return `Downloading ${verify.badSegments.length + verify.missingSegments.length} damaged or missing part(s) again.`;
}

/** Integrity check of a completed download (Downloads > Details > Verify). Stores the result on the record. */
export async function verifyDownload(itemId: string): Promise<VerifyResult | null> {
  await hydrate();
  const rec = useDownloadStore.getState().records[itemId];
  if (!rec || rec.status !== 'done') return null;
  const verify = await verifyStoredMedia(rec, async () => {
    const res = await (await openCache()).match(mediaKey(itemId));
    return res ? res.blob() : null;
  });
  await updateDoneRecord(itemId, { verify });
  return verify;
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
    .reduce((sum, r) => sum + storedSizeOf(r), 0);
  return { usage, quota, persisted, downloadsBytes };
}

if (typeof window !== 'undefined') {
  void hydrate();
}
