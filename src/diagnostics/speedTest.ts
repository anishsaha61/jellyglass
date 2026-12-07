// Download speed test, storage write speed test, background-fetch test (Diagnostics page).
//
// Speed test: reads ~48 MB of a real movie file (the same original-file endpoint the downloader uses) with 1, then 4,
// then 8 parallel ranged streams, each stage on a DIFFERENT region of the file (so the server's page cache cannot make
// later stages look faster), and reports MB/s (1 MB = 1,000,000 bytes) for each. A 4th stage re-reads the first
// stage's region with 4 streams: the server just read it, so it normally comes from the server's RAM, not its disk.
// If that is much faster than a fresh region, the server's disk is the limit. Never reads more than HARD_CAP bytes.
// The received bytes are counted and DISCARDED: this test never touches storage, so it measures only the network +
// server path. The storage write test below measures the phone's IndexedDB writes on their own.
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { BGFETCH_FLAG_KEY, HTTP1_PER_HOST } from '@/offline/downloads';
import { dbDeleteSegments, dbPutSegment, dbPutSegments } from '@/offline/db';

export const STAGE_BYTES = 48_000_000;
export const STREAM_COUNTS = [1, 4, 8] as const;
export const HARD_CAP = 200_000_000;
const CACHED_STREAMS = 4;

export interface SpeedStage {
  streams: number;
  bytes: number;
  seconds: number;
  mbps: number;
  note?: string;
  /** Re-read of an already-read region (served from the server's RAM cache, normally). */
  cached?: boolean;
  /** Most bodies streaming at the same time, as observed in the page. */
  maxConcurrent?: number;
  /** Time-weighted average of bodies streaming at once. */
  avgConcurrent?: number;
  /** Longest wait from fetch() to response headers (a request queued by the browser waits here). */
  maxHeaderWaitMs?: number;
  /** The browser could not run all streams at once (e.g. 6-connection limit per host over plain http). */
  clamped?: boolean;
}

export interface SpeedTestResult {
  startedAt: string;
  item: string;
  fileSize: number;
  stages: SpeedStage[];
  totalBytes: number;
  cancelled: boolean;
  error?: string;
  verdict: string;
  /** The server URL is plain http (HTTP/1.1, at most 6 connections per host in the browser). */
  plainHttp?: boolean;
}

export interface SpeedProgress {
  stage: number;
  stages: number;
  streams: number;
  bytes: number;
  stageBytes: number;
  mbps: number;
  cached?: boolean;
}

async function pickMovie(signal: AbortSignal): Promise<{ item: BaseItemDto; size: number; sourceId?: string } | null> {
  const res = await api.getItems({ includeItemTypes: ['Movie'], recursive: true, limit: 20, fields: ['MediaSources'] }, signal);
  const withSize = res.Items.map((item) => ({ item, size: item.MediaSources?.[0]?.Size ?? 0, sourceId: item.MediaSources?.[0]?.Id }));
  // "First movie", preferring one big enough for three distinct 48 MB regions.
  return withSize.find((m) => m.size >= STAGE_BYTES * 3) ?? withSize.sort((a, b) => b.size - a.size)[0] ?? null;
}

/** Headline used when parallel streams do not beat one stream. */
export const OUTSIDE_APP_HEADLINE = "More connections don't help: the limit is outside the app (Wi-Fi, Tailscale route, or the server's disk).";

/** Interpret 1 / 4 / 8 stream throughput (+ the cached re-read stage). Exported for tests. */
export function speedVerdict(stages: SpeedStage[]): string {
  const fresh = stages.filter((s) => !s.cached);
  const by = (n: number) => fresh.find((s) => s.streams === n)?.mbps;
  const s1 = by(1);
  const s4 = by(4);
  const s8 = by(8);
  const cached = stages.find((s) => s.cached)?.mbps;
  if (s1 == null) return 'Not enough data to judge.';
  const fmt = (v: number) => v.toFixed(1);
  const best = Math.max(s1, s4 ?? 0, s8 ?? 0);
  const freshRef = s4 ?? best;
  let disk = '';
  if (cached != null) {
    if (cached >= freshRef * 1.6) {
      disk = ` Data the server had just read (so it sat in the server's memory) came at ${fmt(cached)} MB/s, ${(cached / freshRef).toFixed(1)}x a fresh part of the file: the SERVER'S DISK is the limit (busy or slow hard disk, e.g. a torrent client or another stream on the same drive, or a sleeping disk). Fewer parallel connections can even be faster on a hard disk.`;
    } else {
      disk = ` Data the server already had in memory came no faster (${fmt(cached)} MB/s), so the server's disk is NOT the limit: it is the network between this phone and the server (Wi-Fi signal or band, the router, or the server's own network link).`;
    }
  }
  const clamp = fresh.some((s) => s.clamped) ? ' (The browser ran fewer streams at once than asked; see the stage details.)' : '';
  if (s1 >= 30) return `One connection already reaches ${fmt(s1)} MB/s, so the network is not what limits your downloads. If downloads are still slow, compare with the storage write speed test below.`;
  if (s4 == null) return `One stream: ${fmt(s1)} MB/s. Run the full test to compare with parallel streams.`;
  const r4 = s4 / s1;
  const r8 = s8 != null ? s8 / Math.max(s4, 0.01) : 1;
  if (r4 >= 2.5) {
    return `4 streams reached ${fmt(s4)} MB/s, about ${r4.toFixed(1)}x one stream (${fmt(s1)} MB/s). The limit is PER CONNECTION, so parallel downloads help a lot: keep Settings > Downloads > Parallel connections at 4${r8 >= 1.5 ? ' or raise it to 8 (8 streams were still faster)' : ''}.${clamp}${disk}`;
  }
  if (r4 >= 1.4) {
    return `4 streams gave ${fmt(s4)} MB/s versus ${fmt(s1)} MB/s for one: a partial gain (${r4.toFixed(1)}x). Part of the limit is per connection, part is the shared path.${clamp}${disk}`;
  }
  return `${OUTSIDE_APP_HEADLINE} 1 stream ${fmt(s1)} MB/s, 4 streams ${fmt(s4)} MB/s${s8 != null ? `, 8 streams ${fmt(s8)} MB/s` : ''}: the whole path tops out at about ${fmt(best)} MB/s.${disk}${
    cached == null ? ' Check the Wi-Fi signal and band (5 GHz / 6 GHz, close to the router), and whether the server\'s disk is busy.' : ''
  } Tailscale only matters if it is switched on on the phone. Keep the connections setting at 1-4.${clamp}`;
}

export async function runSpeedTest(opts: { signal: AbortSignal; onProgress: (p: SpeedProgress) => void }): Promise<SpeedTestResult> {
  const { signal, onProgress } = opts;
  const out: SpeedTestResult = { startedAt: new Date().toISOString(), item: '-', fileSize: 0, stages: [], totalBytes: 0, cancelled: false, verdict: '' };
  try {
    const pick = await pickMovie(signal);
    if (!pick || pick.size <= 0) throw new Error('No movie with a known file size found in the library.');
    out.item = pick.item.Name ?? pick.item.Id;
    out.fileSize = pick.size;
    const url = api.url(`/Videos/${pick.item.Id}/stream`, { static: true, MediaSourceId: pick.sourceId, DeviceId: api.deviceId, ...api.tokenQuery() });
    out.plainHttp = url.startsWith('http:');

    const plan: Array<{ streams: number; region: number; cached: boolean }> = [
      ...STREAM_COUNTS.map((streams, i) => ({ streams, region: i, cached: false })),
      { streams: CACHED_STREAMS, region: 0, cached: true },
    ];
    for (let si = 0; si < plan.length; si++) {
      const { streams, region, cached } = plan[si]!;
      const stageBytes = Math.min(STAGE_BYTES, pick.size);
      // Region for this stage; distinct per stage when the file is large enough, otherwise wrap (and say so).
      let base = region * STAGE_BYTES;
      let note: string | undefined;
      if (base + stageBytes > pick.size) {
        base = Math.max(0, pick.size - stageBytes);
        note = 'file is small: regions overlap, server cache may inflate this result';
      }
      if (cached) note = 'same part of the file as the 1-stream stage: normally served from the server\'s memory';
      if (out.totalBytes + stageBytes > HARD_CAP) break;
      const per = Math.floor(stageBytes / streams);
      let got = 0;
      const t0 = performance.now();
      let lastEmit = 0;
      // Observed concurrency: how many bodies are really streaming at once (time-weighted).
      let active = 0;
      let maxActive = 0;
      let weighted = 0;
      let lastChange = t0;
      let maxHeaderWait = 0;
      const setActive = (d: number) => {
        const now = performance.now();
        weighted += active * (now - lastChange);
        lastChange = now;
        active += d;
        maxActive = Math.max(maxActive, active);
      };
      await Promise.all(
        Array.from({ length: streams }, async (_, k) => {
          const start = base + k * per;
          const end = start + per - 1;
          const tf = performance.now();
          const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, cache: 'no-store', signal });
          maxHeaderWait = Math.max(maxHeaderWait, performance.now() - tf);
          if (res.status !== 206) {
            void res.body?.cancel().catch(() => undefined);
            throw new Error(res.status === 200 ? 'The server ignores Range requests, so parallel downloads cannot be used.' : `Server returned ${res.status}`);
          }
          const reader = res.body!.getReader();
          setActive(1);
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              got += value.byteLength;
              out.totalBytes += value.byteLength;
              if (out.totalBytes > HARD_CAP) {
                void reader.cancel();
                throw new Error('Test stopped at the data cap');
              }
              const now = performance.now();
              if (now - lastEmit > 250) {
                lastEmit = now;
                onProgress({ stage: si + 1, stages: plan.length, streams, bytes: got, stageBytes, mbps: got / ((now - t0) / 1000) / 1e6, cached });
              }
            }
          } finally {
            setActive(-1);
          }
        }),
      );
      const seconds = (performance.now() - t0) / 1000;
      setActive(0);
      const avgConcurrent = seconds > 0 ? weighted / (seconds * 1000) : 0;
      const clamped = maxActive < streams;
      if (clamped && !note) {
        note = `only ${maxActive} of ${streams} streams ran at once${out.plainHttp && streams > HTTP1_PER_HOST ? ` (browser limit: ${HTTP1_PER_HOST} connections per server over plain http)` : ''}`;
      }
      out.stages.push({ streams, bytes: got, seconds, mbps: got / seconds / 1e6, note, cached, maxConcurrent: maxActive, avgConcurrent, maxHeaderWaitMs: maxHeaderWait, clamped });
      onProgress({ stage: si + 1, stages: plan.length, streams, bytes: got, stageBytes, mbps: got / seconds / 1e6, cached });
    }
    out.verdict = speedVerdict(out.stages);
  } catch (e) {
    if (signal.aborted) {
      out.cancelled = true;
      out.verdict = out.stages.length ? `Cancelled. ${speedVerdict(out.stages)}` : 'Cancelled.';
    } else {
      out.error = e instanceof Error ? e.message : String(e);
      out.verdict = out.stages.length ? `${speedVerdict(out.stages)} (test ended early: ${out.error})` : `Test failed: ${out.error}`;
    }
  }
  return out;
}

export function stageLabel(s: SpeedStage): string {
  return s.cached ? `${s.streams} streams, re-read (server cache)` : `${s.streams} stream${s.streams > 1 ? 's' : ''}`;
}

export function stageDetail(s: SpeedStage): string {
  const conc = s.maxConcurrent != null ? `, ran at once: max ${s.maxConcurrent}, avg ${(s.avgConcurrent ?? 0).toFixed(1)}, slowest response ${Math.round(s.maxHeaderWaitMs ?? 0)} ms` : '';
  return `${(s.bytes / 1e6).toFixed(0)} MB in ${s.seconds.toFixed(1)} s${conc}${s.note ? ` (${s.note})` : ''}`;
}

export function speedTestLines(r: SpeedTestResult): string[] {
  const lines = [
    `Download speed test ${r.startedAt} (network only: received bytes are discarded, nothing is written to storage)`,
    `File: ${r.item} (${(r.fileSize / 1e6).toFixed(0)} MB), data used ${(r.totalBytes / 1e6).toFixed(0)} MB${r.cancelled ? ', cancelled' : ''}${r.plainHttp ? ', server is plain http (HTTP/1.1)' : ''}`,
  ];
  for (const s of r.stages) lines.push(`  ${stageLabel(s)}: ${s.mbps.toFixed(1)} MB/s (${stageDetail(s)})${s.clamped ? ' [CLAMPED]' : ''}`);
  lines.push(`Verdict: ${r.verdict}`);
  return lines;
}

/* ------------------------------------------------------------------ storage write speed test */

export interface StorageTestResult {
  startedAt: string;
  blobs: number;
  blobBytes: number;
  /** One segment per transaction, waiting for each commit (how the previous engine wrote). */
  oneByOneMBps: number;
  avgWriteMs: number;
  maxWriteMs: number;
  /** Several segments per transaction (how the engine writes now when segments queue up). */
  batchedMBps: number;
  error?: string;
  verdict: string;
}

const SCRATCH_ID = '__jellyglass_write_test__';
const W_BLOBS = 8;
const W_SIZE = 8 * 1024 * 1024;

function randomBlob(size: number): Blob {
  const buf = new Uint8Array(size);
  for (let o = 0; o < size; o += 65536) crypto.getRandomValues(buf.subarray(o, Math.min(size, o + 65536)));
  return new Blob([buf]);
}

/** Verdict comparing storage with the network test (if it was run). */
export function storageVerdict(r: StorageTestResult, network?: SpeedTestResult | null): string {
  if (r.error) return `Test failed: ${r.error}`;
  const w = Math.min(r.oneByOneMBps, r.batchedMBps || r.oneByOneMBps);
  const net = network?.stages.length ? Math.max(...network.stages.filter((s) => !s.cached).map((s) => s.mbps)) : null;
  const base = `This phone saves downloaded data at about ${w.toFixed(0)} MB/s (IndexedDB, ${r.avgWriteMs.toFixed(0)} ms per 8 MiB segment on average).`;
  if (net == null) return `${base} Run the download speed test too to compare.`;
  if (w < net * 1.5) return `${base} That is close to the network speed (${net.toFixed(1)} MB/s): storage can be what limits downloads on this phone. Free up storage space and close other apps.`;
  return `${base} That is ${(w / net).toFixed(0)}x the network speed (${net.toFixed(1)} MB/s), so storage is NOT what limits your downloads.`;
}

export async function runStorageWriteTest(signal: AbortSignal): Promise<StorageTestResult> {
  const out: StorageTestResult = { startedAt: new Date().toISOString(), blobs: W_BLOBS * 2, blobBytes: W_SIZE, oneByOneMBps: 0, avgWriteMs: 0, maxWriteMs: 0, batchedMBps: 0, verdict: '' };
  try {
    await dbDeleteSegments(SCRATCH_ID);
    // Random data, created before timing (the writes, not the generator, are measured).
    const blobs = Array.from({ length: W_BLOBS }, () => randomBlob(W_SIZE));
    const times: number[] = [];
    const t0 = performance.now();
    for (let i = 0; i < blobs.length; i++) {
      if (signal.aborted) throw new DOMException('cancelled', 'AbortError');
      const t = performance.now();
      await dbPutSegment(SCRATCH_ID, i, blobs[i]!);
      times.push(performance.now() - t);
    }
    const s1 = (performance.now() - t0) / 1000;
    out.oneByOneMBps = (W_BLOBS * W_SIZE) / s1 / 1e6;
    out.avgWriteMs = times.reduce((a, b) => a + b, 0) / times.length;
    out.maxWriteMs = Math.max(...times);
    const more = Array.from({ length: W_BLOBS }, () => randomBlob(W_SIZE));
    const t1 = performance.now();
    for (let i = 0; i < more.length; i += 4) {
      if (signal.aborted) throw new DOMException('cancelled', 'AbortError');
      await dbPutSegments(SCRATCH_ID, more.slice(i, i + 4).map((blob, k) => ({ index: W_BLOBS + i + k, blob })));
    }
    out.batchedMBps = (W_BLOBS * W_SIZE) / ((performance.now() - t1) / 1000) / 1e6;
  } catch (e) {
    out.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  } finally {
    await dbDeleteSegments(SCRATCH_ID).catch(() => undefined);
  }
  out.verdict = storageVerdict(out);
  return out;
}

export function storageTestLines(r: StorageTestResult, network?: SpeedTestResult | null): string[] {
  if (r.error) return [`Storage write speed test ${r.startedAt}: FAILED ${r.error}`];
  return [
    `Storage write speed test ${r.startedAt}: ${r.blobs} x ${(r.blobBytes / 1048576).toFixed(0)} MiB random blobs into IndexedDB (deleted afterwards)`,
    `  one per transaction: ${r.oneByOneMBps.toFixed(1)} MB/s (avg ${r.avgWriteMs.toFixed(0)} ms, max ${r.maxWriteMs.toFixed(0)} ms per write)`,
    `  4 per transaction: ${r.batchedMBps.toFixed(1)} MB/s`,
    `Verdict: ${storageVerdict(r, network)}`,
  ];
}

/* ------------------------------------------------------------------ background fetch test */

interface BgRegistration {
  result: '' | 'success' | 'failure';
  failureReason: string;
  downloaded: number;
  abort: () => Promise<boolean>;
}
interface BgManager {
  fetch: (id: string, req: Request, opts: { title: string; icons: Array<{ src: string; sizes: string; type: string }>; downloadTotal: number }) => Promise<BgRegistration>;
}

export interface BgFetchResult {
  supported: boolean;
  outcome: 'success' | 'failure' | 'timeout' | 'unsupported' | 'error';
  detail: string;
  downloaded?: number;
  failureReason?: string;
  mixedContentLikely: boolean;
}

/**
 * Try a ~1 MB Background Fetch of a real item. Whether the browser lets a background fetch from this (https) origin
 * to the Jellyfin server work - especially when the server is plain http (mixed content) - is exactly what this
 * reports.
 */
export async function runBackgroundFetchTest(signal: AbortSignal): Promise<BgFetchResult> {
  const res = await runBackgroundFetchTestInner(signal);
  // A pass enables the downloader's Background Fetch path for this server; anything else turns it off.
  try {
    if (res.outcome === 'success') localStorage.setItem(BGFETCH_FLAG_KEY, JSON.stringify({ ok: true, server: api.serverUrl, at: Date.now() }));
    else localStorage.removeItem(BGFETCH_FLAG_KEY);
  } catch {
    /* storage unavailable */
  }
  return res;
}

async function runBackgroundFetchTestInner(signal: AbortSignal): Promise<BgFetchResult> {
  const serverIsHttp = (api.serverUrl ?? '').startsWith('http:') && location.protocol === 'https:';
  const base = { mixedContentLikely: serverIsHttp };
  if (!('serviceWorker' in navigator)) return { ...base, supported: false, outcome: 'unsupported', detail: 'No service worker support.' };
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return { ...base, supported: false, outcome: 'unsupported', detail: 'No active service worker registration (open the installed app / production build).' };
  if (!('backgroundFetch' in reg)) return { ...base, supported: false, outcome: 'unsupported', detail: 'This browser has no Background Fetch API (registration.backgroundFetch missing).' };
  const bgm = (reg as unknown as { backgroundFetch: BgManager }).backgroundFetch;
  try {
    const movies = await api.getItems({ includeItemTypes: ['Movie'], recursive: true, limit: 1, fields: ['MediaSources'] }, signal);
    const m = movies.Items[0];
    if (!m) return { ...base, supported: true, outcome: 'error', detail: 'No movie found to test with.' };
    const url = api.url(`/Videos/${m.Id}/stream`, { static: true, MediaSourceId: m.MediaSources?.[0]?.Id, DeviceId: api.deviceId, ...api.tokenQuery() });
    const id = `jg-bgtest-${Date.now()}`;
    const bg = await bgm.fetch(id, new Request(url, { headers: { Range: 'bytes=0-1048575' } }), {
      title: 'Jellyglass background fetch test',
      icons: [{ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' }],
      downloadTotal: 1048576,
    });
    const t0 = Date.now();
    while (!signal.aborted && Date.now() - t0 < 20000) {
      if (bg.result !== '') break;
      await new Promise((r) => setTimeout(r, 300));
    }
    const result = bg.result;
    const out: BgFetchResult = {
      ...base,
      supported: true,
      outcome: result === 'success' ? 'success' : result === 'failure' ? 'failure' : 'timeout',
      detail: result === 'success' ? `Background fetch of ${(bg.downloaded / 1024).toFixed(0)} KiB succeeded.` : result === 'failure' ? `Background fetch failed (${bg.failureReason || 'unknown reason'}).` : 'No result within 20 s (the browser may be waiting for permission or the notification).',
      downloaded: bg.downloaded,
      failureReason: bg.failureReason,
    };
    if (result === '') void bg.abort().catch(() => undefined);
    return out;
  } catch (e) {
    return { ...base, supported: true, outcome: 'error', detail: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

export function bgFetchLines(r: BgFetchResult): string[] {
  return [
    `Background fetch test: ${r.outcome.toUpperCase()} - ${r.detail}`,
    ...(r.mixedContentLikely ? ['  note: the server is plain http and the app is https (mixed content); browsers often block background fetches in that case. Serving Jellyfin over HTTPS would fix that.'] : []),
    r.outcome === 'success' ? '  Downloads of large files now use Background Fetch automatically (keeps going with the screen off).' : '  Downloads use the in-page segment downloader (+ keep-alive).',
  ];
}
