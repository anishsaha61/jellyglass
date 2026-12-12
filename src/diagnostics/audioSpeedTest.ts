// Diagnostics > Audio track speed test: how fast does THIS Jellyfin server make an extra audio track?
//
// Requests the start of the same audio extraction the app uses for the server route (from StartTimeTicks=0) and stops
// after ~90 s of media or a time limit, then reports the server's speed as a multiple of real time, measured from the
// media time inside the fragments received (./mp4AudioOnly.ts), not from byte counts:
// 1. 'server-transcode' (tiny re-encoded picture: the server decodes the video) -> "converts at 2.1x real time: a 3 h
//    film takes ~85 min per track".
// 2. 'server-remux' (video copied, not decoded) -> network throughput and how long the whole file would take.
// The results are remembered (../offline/audioExtract.ts noteServerPerf) and used to pick the faster server route and
// for the ETAs shown in the picker / Downloads. Nothing is stored; the server job is stopped right after.
import { api } from '@/api/jellyfin';
import type { MediaStream } from '@/api/types';
import { noteServerPerf } from '@/offline/audioExtract';
import { useDownloadStore } from '@/offline/downloads';
import { Mp4AudioOnly } from '@/offline/mp4AudioOnly';
import { audioSidecarPlan, describeParams, embeddedAudioIndexOf } from '@/offline/sidecars';
import { fmtDuration } from '@/offline/sidecarStats';

export interface AudioProbe {
  route: 'server-transcode' | 'server-remux';
  request: string;
  /** Wall time until the first response byte (server start-up: ffmpeg launch, probing). */
  firstByteMs: number;
  elapsedMs: number;
  bytes: number;
  mediaSec: number;
  /** Media seconds per wall second over the whole probe (start-up included). */
  rtx: number;
  /** Same, from the first audio received (steady state). */
  steadyRtx: number;
  bps: number;
  error?: string;
}

export interface AudioSpeedResult {
  item: string | null;
  runtimeSec: number;
  fileBytes: number;
  track: string;
  probes: AudioProbe[];
  summary: string[];
  error?: string;
}

const MEDIA_TARGET = 90;

async function probe(url: string, request: string, route: AudioProbe['route'], limitMs: number, signal: AbortSignal, onTick?: (p: AudioProbe) => void): Promise<AudioProbe> {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  signal.addEventListener('abort', stop);
  const t0 = performance.now();
  const p: AudioProbe = { route, request, firstByteMs: 0, elapsedMs: 0, bytes: 0, mediaSec: 0, rtx: 0, steadyRtx: 0, bps: 0 };
  const rw = new Mp4AudioOnly();
  let firstAudio = -1;
  let firstAudioSec = 0;
  const timer = setTimeout(stop, limitMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`Server returned ${res.status}`);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const now = performance.now();
      if (!p.bytes) p.firstByteMs = now - t0;
      p.bytes += value.byteLength;
      try {
        rw.push(value);
      } catch {
        /* not understood: bytes still count, media time stays 0 */
      }
      if (firstAudio < 0 && rw.info.mediaSec > 0) {
        firstAudio = now;
        firstAudioSec = rw.info.mediaSec;
      }
      p.mediaSec = rw.info.mediaSec;
      p.elapsedMs = now - t0;
      onTick?.({ ...p });
      if (p.mediaSec >= MEDIA_TARGET) break;
    }
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  } catch (err) {
    if (!(err instanceof DOMException && err.name === 'AbortError')) p.error = err instanceof Error ? err.message : String(err);
    if (signal.aborted) p.error = 'cancelled';
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    ctrl.abort();
  }
  p.elapsedMs = performance.now() - t0;
  const el = p.elapsedMs / 1000;
  p.rtx = el > 0 ? p.mediaSec / el : 0;
  const steadyEl = firstAudio > 0 ? (t0 + p.elapsedMs - firstAudio) / 1000 : 0;
  p.steadyRtx = steadyEl > 1 ? (p.mediaSec - firstAudioSec) / steadyEl : p.rtx;
  p.bps = el > 0 ? p.bytes / el : 0;
  return p;
}

/** Run both probes on the first downloaded video (needs the server). */
export async function runAudioSpeedTest(opts: { signal: AbortSignal; onProgress?: (line: string) => void; transcodeLimitMs?: number; remuxLimitMs?: number }): Promise<AudioSpeedResult> {
  const recs = Object.values(useDownloadStore.getState().records)
    .filter((r) => r.status === 'done' && r.kind === 'video' && r.item.MediaSources?.[0]?.MediaStreams?.some((s) => s.Type === 'Audio'))
    .sort((a, b) => a.downloadedAt.localeCompare(b.downloadedAt));
  const rec = recs[0];
  if (!rec) return { item: null, runtimeSec: 0, fileBytes: 0, track: '', probes: [], summary: [], error: 'No downloaded video: download a film first (the test uses the first downloaded video).' };
  if (!api.isAuthenticated || navigator.onLine === false) return { item: rec.item.Name ?? rec.itemId, runtimeSec: 0, fileBytes: 0, track: '', probes: [], summary: [], error: 'Needs the server: connect to your network first.' };
  const source = rec.item.MediaSources![0]!;
  const audios = (source.MediaStreams ?? []).filter((s) => s.Type === 'Audio' && !s.IsExternal);
  const embedded = embeddedAudioIndexOf(rec);
  const stream: MediaStream = audios.find((s) => s.Index !== embedded) ?? audios[0]!;
  const runtimeSec = (source.RunTimeTicks ?? rec.item.RunTimeTicks ?? 0) / 1e7;
  const fileBytes = source.Size ?? rec.totalBytes ?? rec.size;
  const result: AudioSpeedResult = { item: rec.item.Name ?? rec.itemId, runtimeSec, fileBytes, track: `#${stream.Index} ${stream.DisplayTitle ?? stream.Codec ?? ''}`, probes: [], summary: [] };
  const video = (source.MediaStreams ?? []).find((s) => s.Type === 'Video');
  for (const route of ['server-transcode', 'server-remux'] as const) {
    if (opts.signal.aborted) break;
    if (route === 'server-remux' && !video) continue;
    const plan = audioSidecarPlan(rec.itemId, source, stream, undefined, route === 'server-remux');
    const params = { ...plan.params, StartTimeTicks: 0 };
    const playSessionId = `spd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const url = api.url(plan.path, { ...params, DeviceId: api.deviceId, PlaySessionId: playSessionId, ...api.tokenQuery() });
    const label = route === 'server-transcode' ? 'Server conversion' : 'Server copy';
    opts.onProgress?.(`${label}: starting...`);
    const p = await probe(url, `${plan.path}?${describeParams(params)}`, route, route === 'server-transcode' ? (opts.transcodeLimitMs ?? 60_000) : (opts.remuxLimitMs ?? 20_000), opts.signal, (t) =>
      opts.onProgress?.(`${label}: ${Math.round(t.mediaSec)} s of audio in ${(t.elapsedMs / 1000).toFixed(0)} s (${(t.bytes / 1e6).toFixed(1)} MB)`),
    );
    void api.stopEncoding(playSessionId).catch(() => undefined);
    result.probes.push(p);
  }
  const tr = result.probes.find((p) => p.route === 'server-transcode');
  const rm = result.probes.find((p) => p.route === 'server-remux');
  const film = runtimeSec > 0 ? ` this film (${fmtDuration(runtimeSec)})` : '';
  if (tr && !tr.error && tr.mediaSec > 5) {
    const rtx = tr.steadyRtx || tr.rtx;
    noteServerPerf({ transcodeRtx: rtx });
    result.summary.push(
      `Server converts at ${rtx.toFixed(1)}x real time${rtx < 1 ? ' (slower than playback)' : ''}: a 3 h film takes ~${fmtDuration(10800 / rtx)} per track${film ? `,${film} ~${fmtDuration(runtimeSec / rtx)}` : ''}. Start-up ${(tr.firstByteMs / 1000).toFixed(1)} s.`,
    );
  } else if (tr) {
    result.summary.push(`Server conversion: ${tr.error ? `failed (${tr.error})` : `only ${tr.mediaSec.toFixed(0)} s of audio in ${(tr.elapsedMs / 1000).toFixed(0)} s - extremely slow or still starting`}.`);
  }
  if (rm && !rm.error && rm.bytes > 1e6) {
    noteServerPerf({ remuxBps: rm.bps });
    result.summary.push(
      `Server copy route: ${(rm.bps / 1e6).toFixed(1)} MB/s${fileBytes ? `; the whole ${(fileBytes / 1e9).toFixed(1)} GB file takes ~${fmtDuration(fileBytes / rm.bps)} per track` : ''} (no video decoding on the server).`,
    );
  } else if (rm) {
    result.summary.push(`Server copy route: ${rm.error ? `failed (${rm.error})` : 'no data'}.`);
  }
  result.summary.push('Tracks of a downloaded film are normally copied out of the file on this phone instead (no server): the server routes are only for tracks this device cannot decode, or compatible copies.');
  return result;
}

export function audioSpeedLines(r: AudioSpeedResult): string[] {
  if (r.error) return [`Item: ${r.item ?? '-'}`, `Error: ${r.error}`];
  const lines = [`Item: ${r.item} (${fmtDuration(r.runtimeSec)}, ${(r.fileBytes / 1e9).toFixed(2)} GB), track ${r.track}`, ...r.summary];
  for (const p of r.probes) {
    lines.push(
      `  ${p.route}: ${p.mediaSec.toFixed(1)} s of audio in ${(p.elapsedMs / 1000).toFixed(1)} s (first byte ${(p.firstByteMs / 1000).toFixed(1)} s), ${(p.bytes / 1e6).toFixed(1)} MB at ${(p.bps / 1e6).toFixed(2)} MB/s, ${p.rtx.toFixed(2)}x real time overall, ${p.steadyRtx.toFixed(2)}x steady${p.error ? `, error: ${p.error}` : ''}`,
      `    ${p.request}`,
    );
  }
  return lines;
}
