// Download speed test + background-fetch test (Diagnostics page).
//
// Speed test: reads ~48 MB of a real movie file (the same original-file endpoint the downloader uses) with 1, then 4,
// then 8 parallel ranged streams, each stage on a DIFFERENT region of the file (so the server's page cache cannot make
// later stages look faster), and reports MB/s (1 MB = 1,000,000 bytes) for each. Never reads more than HARD_CAP bytes.
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { BGFETCH_FLAG_KEY } from '@/offline/downloads';

export const STAGE_BYTES = 48_000_000;
export const STREAM_COUNTS = [1, 4, 8] as const;
export const HARD_CAP = 200_000_000;

export interface SpeedStage {
  streams: number;
  bytes: number;
  seconds: number;
  mbps: number;
  note?: string;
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
}

export interface SpeedProgress {
  stage: number;
  stages: number;
  streams: number;
  bytes: number;
  stageBytes: number;
  mbps: number;
}

async function pickMovie(signal: AbortSignal): Promise<{ item: BaseItemDto; size: number; sourceId?: string } | null> {
  const res = await api.getItems({ includeItemTypes: ['Movie'], recursive: true, limit: 20, fields: ['MediaSources'] }, signal);
  const withSize = res.Items.map((item) => ({ item, size: item.MediaSources?.[0]?.Size ?? 0, sourceId: item.MediaSources?.[0]?.Id }));
  // "First movie", preferring one big enough for three distinct 48 MB regions.
  return withSize.find((m) => m.size >= STAGE_BYTES * 3) ?? withSize.sort((a, b) => b.size - a.size)[0] ?? null;
}

/** Interpret 1 / 4 / 8 stream throughput. Exported for tests. */
export function speedVerdict(stages: SpeedStage[]): string {
  const by = (n: number) => stages.find((s) => s.streams === n)?.mbps;
  const s1 = by(1);
  const s4 = by(4);
  const s8 = by(8);
  if (s1 == null) return 'Not enough data to judge.';
  const fmt = (v: number) => v.toFixed(1);
  if (s1 >= 30) return `One connection already reaches ${fmt(s1)} MB/s, so the network is not what limits your downloads. If downloads are still slow, the slowdown is on the phone (storage writes) or in how the app was used.`;
  if (s4 == null) return `One stream: ${fmt(s1)} MB/s. Run the full test to compare with parallel streams.`;
  const r4 = s4 / s1;
  const r8 = s8 != null ? s8 / Math.max(s4, 0.01) : 1;
  if (r4 >= 2.5) {
    return `4 streams reached ${fmt(s4)} MB/s, about ${r4.toFixed(1)}x one stream (${fmt(s1)} MB/s). The limit is PER CONNECTION, so parallel downloads help a lot: keep Settings > Downloads > Parallel connections at 4${r8 >= 1.5 ? ' or raise it to 8 (8 streams were still faster)' : ''}.`;
  }
  if (r4 >= 1.4) {
    return `4 streams gave ${fmt(s4)} MB/s versus ${fmt(s1)} MB/s for one: a partial gain (${r4.toFixed(1)}x). Part of the limit is per connection, part is the shared path. Parallel downloads help somewhat; also compare with Tailscale off and on 5 GHz Wi-Fi.`;
  }
  return `1 stream ${fmt(s1)} MB/s and 4 streams ${fmt(s4)} MB/s are about the same: the limit is the TOTAL path or the server, not the number of connections, so parallel downloads will not help much. Likely suspects: Wi-Fi band or signal, Tailscale subnet route or relay, the server's hard disk, or server CPU. Compare with Tailscale OFF and with the phone on the 5 GHz Wi-Fi band, then run this test again.`;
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

    for (let si = 0; si < STREAM_COUNTS.length; si++) {
      const streams = STREAM_COUNTS[si]!;
      const stageBytes = Math.min(STAGE_BYTES, pick.size);
      // Region for this stage; distinct per stage when the file is large enough, otherwise wrap (and say so).
      let base = si * STAGE_BYTES;
      let note: string | undefined;
      if (base + stageBytes > pick.size) {
        base = Math.max(0, pick.size - stageBytes);
        note = 'file is small: regions overlap, server cache may inflate this result';
      }
      if (out.totalBytes + stageBytes > HARD_CAP) break;
      const per = Math.floor(stageBytes / streams);
      let got = 0;
      const t0 = performance.now();
      let lastEmit = 0;
      await Promise.all(
        Array.from({ length: streams }, async (_, k) => {
          const start = base + k * per;
          const end = start + per - 1;
          const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, cache: 'no-store', signal });
          if (res.status !== 206) {
            void res.body?.cancel().catch(() => undefined);
            throw new Error(res.status === 200 ? 'The server ignores Range requests, so parallel downloads cannot be used.' : `Server returned ${res.status}`);
          }
          const reader = res.body!.getReader();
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
              onProgress({ stage: si + 1, stages: STREAM_COUNTS.length, streams, bytes: got, stageBytes, mbps: got / ((now - t0) / 1000) / 1e6 });
            }
          }
        }),
      );
      const seconds = (performance.now() - t0) / 1000;
      out.stages.push({ streams, bytes: got, seconds, mbps: got / seconds / 1e6, note });
      onProgress({ stage: si + 1, stages: STREAM_COUNTS.length, streams, bytes: got, stageBytes, mbps: got / seconds / 1e6 });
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

export function speedTestLines(r: SpeedTestResult): string[] {
  const lines = [`Download speed test ${r.startedAt}`, `File: ${r.item} (${(r.fileSize / 1e6).toFixed(0)} MB), data used ${(r.totalBytes / 1e6).toFixed(0)} MB${r.cancelled ? ', cancelled' : ''}`];
  for (const s of r.stages) lines.push(`  ${s.streams} stream${s.streams > 1 ? 's' : ' '}: ${s.mbps.toFixed(1)} MB/s (${(s.bytes / 1e6).toFixed(0)} MB in ${s.seconds.toFixed(1)} s)${s.note ? ` [${s.note}]` : ''}`);
  lines.push(`Verdict: ${r.verdict}`);
  return lines;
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
