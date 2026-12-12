// OWNER: music/offline agent.
// Where an extra (sidecar) audio track comes from, and the LOCAL extraction runner.
//
// Routes (decided per track when it starts, see `chooseAudioRoute`):
// - 'local-copy'    The video file is fully downloaded (original file, not a compatible copy) and the browser can play
//                   the track's codec: its packets are copied out of the stored file in a Web Worker
//                   (./audioExtract.worker.ts, Mediabunny). No server, no network, no re-encoding; about one sequential
//                   read of the file (local storage speed).
// - 'local-convert' Same, but the codec does not play in <audio> while this device can decode it: AC3 / E-AC3 (WASM
//                   decoder), PCM, or multichannel AAC that failed the play test. Decoded and re-encoded to stereo
//                   Opus/AAC on the phone (WebCodecs). Still no server.
// - 'server-transcode' Jellyfin makes it (`/Videos/{id}/stream.mp4?AudioStreamIndex=N` with a tiny picture): the server
//                   DECODES THE WHOLE VIDEO to do so (EncodingHelper: a video request always maps a video stream and the
//                   fps=1 filter runs after the decoder), so it takes runtime / (server speed) - slow on a small CPU.
// - 'server-remux'  Jellyfin copies the video stream (no decoding, `VideoCodec=<source codec>&AllowVideoStreamCopy=true`)
//                   and converts only the audio; the app drops the picture while it arrives (./mp4AudioOnly.ts). Light on
//                   the server CPU but transfers the WHOLE video size. Chosen over transcoding when the measured network
//                   speed makes it faster (see `serverEstimates`).
// Local routes need the original file on this device; tracks of a compatible copy (it holds one audio track), external
// audio files and DTS / TrueHD (no decoder in the browser) use a server route.
import type { MediaSourceInfo, MediaStream } from '@/api/types';
import { audioCodecString, normalizeContainer } from './compat';
import type { DownloadRecord } from './downloads';

export type AudioRoute = 'local-copy' | 'local-convert' | 'server-transcode' | 'server-remux';

export const ROUTE_LABEL: Record<AudioRoute, string> = {
  'local-copy': 'Extracted from your download (fast, no server)',
  'local-convert': 'Converted on this device from your download (no server)',
  'server-transcode': 'Converted by the server (slow: it decodes the whole video)',
  'server-remux': 'Copied by the server (downloads the whole video, keeps only the audio)',
};

export const isLocalRoute = (r: AudioRoute | undefined) => r === 'local-copy' || r === 'local-convert';

/** What this browser can do with audio (measured once; fake in tests). */
export interface AudioCaps {
  /** canPlayType answers for audio-only MP4 / WebM by RFC 6381 codec string ('mp4a.40.2', 'opus', 'ac-3', ...). */
  playMp4: Record<string, boolean>;
  playWebmVorbis: boolean;
  /** MediaCapabilities says 6-channel AAC plays (unknown = true; the play test after extraction has the last word). */
  aacMultichannel: boolean;
  /** WebCodecs can encode Opus / AAC stereo (local conversion target). */
  encodeOpus: boolean;
  encodeAac: boolean;
  /** WebCodecs (or a bundled decoder) can decode these Jellyfin codec names. */
  decode: Record<string, boolean>;
  workers: boolean;
}

const lc = (s: string | undefined) => (s ?? '').trim().toLowerCase();

/** Containers the worker can demux (Mediabunny: Matroska/WebM, ISOBMFF, MPEG-TS, Ogg...). */
const LOCAL_CONTAINERS = new Set(['mkv', 'webm', 'mp4', 'mov', '3gp', 'ts', 'm2ts', 'mts', 'ogg', 'ogv']);
/** Codecs the extraction can copy into MP4 (Vorbis goes into WebM). */
const MP4_COPYABLE = new Set(['aac', 'mp3', 'opus', 'flac', 'ac3', 'eac3']);
/** Codecs the worker can decode for a local conversion (WebCodecs, the AC3 WASM decoder, built-in PCM). */
const LOCAL_DECODABLE = new Set(['aac', 'mp3', 'opus', 'flac', 'vorbis', 'ac3', 'eac3', 'pcm_s16le', 'pcm_s16be', 'pcm_s24le', 'pcm_s24be', 'pcm_s32le', 'pcm_f32le', 'pcm_u8', 'pcm_alaw', 'pcm_mulaw']);

export interface ServerPerf {
  /** Measured server transcode speed for sidecar audio (media seconds per wall second), e.g. 2.1. */
  transcodeRtx?: number;
  transcodeAt?: string;
  /** Measured server -> phone throughput of a remux (bytes per second). */
  remuxBps?: number;
  remuxAt?: string;
  /** Throughput of the last video download (bytes/s), a lower-quality hint for the remux estimate. */
  downloadBps?: number;
}

const PERF_KEY = 'jellyglass.audioServerPerf';
export function readServerPerf(): ServerPerf {
  try {
    const raw = globalThis.localStorage?.getItem(PERF_KEY);
    return raw ? (JSON.parse(raw) as ServerPerf) : {};
  } catch {
    return {};
  }
}
export function noteServerPerf(patch: Partial<ServerPerf>): void {
  try {
    const now = new Date().toISOString();
    const p = { ...readServerPerf(), ...patch };
    if (patch.transcodeRtx) p.transcodeAt = now;
    if (patch.remuxBps) p.remuxAt = now;
    globalThis.localStorage?.setItem(PERF_KEY, JSON.stringify(p));
  } catch {
    /* unavailable */
  }
}

/**
 * Assumed server speed when nothing was measured yet: 2x real time. HYPOTHESIS, not a measurement - a 60 s 1080p HEVC
 * clip transcoded Jellyfin-style at 8x real time on a 2-vCPU Xeon (92% of it decoding the video); an i3 of 2015 with other
 * services running is expected to be several times slower. Diagnostics > Audio track speed test replaces it.
 */
export const ASSUMED_TRANSCODE_RTX = 2;

export interface ServerEstimate {
  transcodeSec: number;
  remuxSec: number | null;
  transcodeMeasured: boolean;
  remuxMeasured: boolean;
}

/** Wall-time estimates of the two server routes for a film of `runtimeSec` whose file is `sizeBytes`. */
export function serverEstimates(runtimeSec: number, sizeBytes: number | undefined, perf: ServerPerf = readServerPerf()): ServerEstimate {
  const rtx = perf.transcodeRtx && perf.transcodeRtx > 0 ? perf.transcodeRtx : ASSUMED_TRANSCODE_RTX;
  const bps = perf.remuxBps || perf.downloadBps || 0;
  return {
    transcodeSec: runtimeSec / rtx,
    remuxSec: sizeBytes && bps ? sizeBytes / bps : null,
    transcodeMeasured: !!perf.transcodeRtx,
    remuxMeasured: !!perf.remuxBps,
  };
}

/** Video codecs Jellyfin can copy into the MP4 a remux produces. */
const REMUXABLE_VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg4', 'mpeg2video']);

export interface RouteDecision {
  route: AudioRoute;
  /** Why (one line, for Details / the picker / the report). */
  reason: string;
  /** Output codec / channels of the stored file. */
  codec: string;
  channels?: number;
  mime: string;
  /** Wall time estimate in seconds (0 = unknown / instant-ish). */
  etaSec: number;
  /** Expected stored size. */
  estimatedBytes: number;
}

export interface RouteInput {
  rec: Pick<DownloadRecord, 'variant' | 'kind' | 'status' | 'size' | 'totalBytes'> | null;
  source: MediaSourceInfo;
  stream: MediaStream;
  caps: AudioCaps;
  perf?: ServerPerf;
  /** The local copy of this track failed before (play test / extraction error): do not try that again. */
  avoid?: AudioRoute[];
  /** Planning only (picker): assume the video will be complete when the track runs. */
  assumeComplete?: boolean;
}

/** Jellyfin stream -> RFC 6381 codec string of the audio-only file a local copy would produce. */
function copyCodecString(s: MediaStream): string | null {
  return audioCodecString(s);
}

/** 1-based position of `stream` among the internal audio streams of the source (how the worker finds the track). */
export function audioTrackNumber(source: MediaSourceInfo, stream: MediaStream): number {
  const audios = (source.MediaStreams ?? []).filter((s) => s.Type === 'Audio' && !s.IsExternal).sort((a, b) => a.Index - b.Index);
  return audios.findIndex((s) => s.Index === stream.Index) + 1;
}

/** Can this track be taken from the stored video file at all (independent of codec)? Returns the reason when not. */
export function localSourceProblem(input: Pick<RouteInput, 'rec' | 'source' | 'stream' | 'caps' | 'assumeComplete'>): string | null {
  const { rec, source, stream, caps } = input;
  if (!caps.workers) return 'this browser has no Web Workers';
  if (!rec) return 'the video is not downloaded';
  if (rec.kind && rec.kind !== 'video') return 'not a video download';
  if (rec.variant === 'compatible') return 'the download is a compatible copy with one audio track';
  if (rec.status !== 'done' && !input.assumeComplete) return 'the video download is not complete';
  if (stream.IsExternal) return 'the track is a separate file on the server';
  const container = normalizeContainer(source.Container, source.Path);
  if (container && !LOCAL_CONTAINERS.has(container)) return `the ${container.toUpperCase()} container cannot be read here`;
  if (audioTrackNumber(source, stream) < 1) return 'the track is not in the file';
  return null;
}

const COPY_MAX_BPS = 384_000;
const CONVERT_BPS = 128_000;
const PICTURE_BPS = 24_000;

/** Decide where a track comes from. Pure (caps / perf passed in). */
export function chooseAudioRoute(input: RouteInput): RouteDecision {
  const { source, stream, caps } = input;
  const avoid = new Set(input.avoid ?? []);
  const runtime = (source.RunTimeTicks ?? 0) / 1e7;
  const codec = lc(stream.Codec);
  const ch = stream.Channels;
  const srcBps = stream.BitRate ?? 0;
  const localProblem = localSourceProblem(input);
  const fileBytes = input.rec?.totalBytes ?? input.rec?.size ?? source.Size ?? 0;
  // Local read: about 1 minute per 4 GB at phone storage speed (measured per run; this is only for the label).
  const localReadSec = fileBytes ? Math.max(5, fileBytes / 80e6) : 30;
  if (!localProblem) {
    const cs = copyCodecString(stream);
    const playable =
      codec === 'vorbis' ? caps.playWebmVorbis : !!cs && MP4_COPYABLE.has(codec) && !!caps.playMp4[cs] && (codec !== 'aac' || (ch ?? 2) <= 2 || caps.aacMultichannel);
    if (playable && !avoid.has('local-copy')) {
      return {
        route: 'local-copy',
        reason: 'Copied from the downloaded video file on this device (no conversion, no server).',
        codec,
        channels: ch,
        mime: codec === 'vorbis' ? 'audio/webm' : 'audio/mp4',
        etaSec: localReadSec,
        estimatedBytes: runtime > 0 ? Math.round(((srcBps || 192_000) * runtime) / 8 * 1.01) : 0,
      };
    }
    const decodable = (LOCAL_DECODABLE.has(codec) || codec.startsWith('pcm')) && (caps.decode[codec] ?? codec.startsWith('pcm'));
    if (decodable && (caps.encodeOpus || caps.encodeAac) && !avoid.has('local-convert')) {
      return {
        route: 'local-convert',
        reason: `${codec.toUpperCase()}${ch && ch > 2 ? ` ${ch} ch` : ''} does not play in this browser: converted to stereo ${caps.encodeOpus ? 'Opus' : 'AAC'} on this device from the downloaded file (no server).`,
        codec: caps.encodeOpus ? 'opus' : 'aac',
        channels: 2,
        mime: 'audio/mp4',
        // Decoding + encoding 3 h of audio on a phone: a few minutes (measured during the run).
        etaSec: localReadSec + runtime / 60,
        estimatedBytes: runtime > 0 ? Math.round((CONVERT_BPS * runtime) / 8 * 1.02) : 0,
      };
    }
  }
  // Server routes.
  const cs = copyCodecString(stream);
  const copyAudio = !!cs && MP4_COPYABLE.has(codec) && !!caps.playMp4[cs] && srcBps > 0 && srcBps <= COPY_MAX_BPS;
  const audioBps = copyAudio ? srcBps : CONVERT_BPS;
  const est = serverEstimates(runtime, source.Size, input.perf);
  const video = (source.MediaStreams ?? []).find((s) => s.Type === 'Video');
  const remuxOk = !!video && REMUXABLE_VIDEO.has(lc(video.Codec)) && est.remuxSec !== null && !avoid.has('server-remux');
  const why = localProblem ? `Not from the download: ${localProblem}.` : `${codec.toUpperCase() || 'This codec'} cannot be decoded on this device.`;
  if (remuxOk && est.remuxSec! < est.transcodeSec * 0.8) {
    return {
      route: 'server-remux',
      reason: `${why} The server copies the video without decoding it (about ${Math.round(est.remuxSec! / 60)} min for ${Math.round((source.Size ?? 0) / 1e9 * 10) / 10} GB at the measured network speed) and the app keeps only the audio.`,
      codec: copyAudio ? codec : 'aac',
      channels: copyAudio ? ch : Math.min(2, ch ?? 2),
      mime: 'audio/mp4',
      etaSec: est.remuxSec!,
      estimatedBytes: runtime > 0 ? Math.round((audioBps * runtime) / 8 * 1.02) : 0,
    };
  }
  return {
    route: 'server-transcode',
    reason: `${why} The server decodes the whole video to make it: about ${Math.max(1, Math.round(est.transcodeSec / 60))} min${est.transcodeMeasured ? ' at the measured server speed' : ' (estimate; run Diagnostics > Audio track speed test for your server)'}.`,
    codec: copyAudio ? codec : 'aac',
    channels: copyAudio ? ch : Math.min(2, ch ?? 2),
    mime: 'audio/mp4',
    etaSec: est.transcodeSec,
    estimatedBytes: runtime > 0 ? Math.round(((audioBps + PICTURE_BPS / 3) * runtime) / 8 * 1.02) : 0,
  };
}

/* ------------------------------------------------------------------ capabilities */

let capsPromise: Promise<AudioCaps> | null = null;

/** Measure (once) what this browser can play / decode / encode. */
export function audioCaps(): Promise<AudioCaps> {
  if (capsPromise) return capsPromise;
  capsPromise = (async (): Promise<AudioCaps> => {
    const a = typeof document !== 'undefined' ? document.createElement('audio') : null;
    const can = (m: string) => {
      try {
        return !!a && a.canPlayType(m) !== '';
      } catch {
        return false;
      }
    };
    const playMp4: Record<string, boolean> = {};
    for (const c of ['mp4a.40.2', 'mp4a.40.5', 'mp4a.6B', 'mp3', 'opus', 'flac', 'ac-3', 'ec-3']) playMp4[c] = can(`audio/mp4; codecs="${c}"`);
    const playWebmVorbis = can('audio/webm; codecs="vorbis"');
    let aacMultichannel = true;
    try {
      const mc = (navigator as Navigator & { mediaCapabilities?: MediaCapabilities }).mediaCapabilities;
      if (mc) {
        const r = await mc.decodingInfo({ type: 'file', audio: { contentType: 'audio/mp4; codecs="mp4a.40.2"', channels: '6', samplerate: 48000 } });
        aacMultichannel = r.supported;
      }
    } catch {
      /* unknown: the play test decides */
    }
    type AE = { isConfigSupported(c: { codec: string; sampleRate: number; numberOfChannels: number; bitrate?: number }): Promise<{ supported?: boolean }> };
    const AEnc = (globalThis as unknown as { AudioEncoder?: AE }).AudioEncoder;
    const ADec = (globalThis as unknown as { AudioDecoder?: AE }).AudioDecoder;
    const enc = async (codec: string) => {
      try {
        return !!AEnc && !!(await AEnc.isConfigSupported({ codec, sampleRate: 48000, numberOfChannels: 2, bitrate: CONVERT_BPS })).supported;
      } catch {
        return false;
      }
    };
    const dec = async (codec: string, channels = 2) => {
      try {
        return !!ADec && !!(await ADec.isConfigSupported({ codec, sampleRate: 48000, numberOfChannels: channels })).supported;
      } catch {
        return false;
      }
    };
    const decode: Record<string, boolean> = {
      aac: await dec('mp4a.40.2', 6),
      mp3: await dec('mp3'),
      opus: await dec('opus'),
      flac: await dec('flac'),
      vorbis: await dec('vorbis'),
      // The worker brings its own AC3 / E-AC3 decoder (WebAssembly): needs WebAssembly + WebCodecs encoding.
      ac3: typeof WebAssembly !== 'undefined',
      eac3: typeof WebAssembly !== 'undefined',
    };
    return { playMp4, playWebmVorbis, aacMultichannel, encodeOpus: await enc('opus'), encodeAac: await enc('mp4a.40.2'), decode, workers: typeof Worker !== 'undefined' };
  })();
  return capsPromise;
}

/** Lines for Diagnostics > Copy report. */
export function capsLines(c: AudioCaps): string[] {
  const yes = (b: boolean) => (b ? 'yes' : 'no');
  return [
    `Plays audio-only MP4: ${Object.entries(c.playMp4)
      .map(([k, v]) => `${k} ${yes(v)}`)
      .join(', ')}; WebM Vorbis ${yes(c.playWebmVorbis)}; AAC 5.1 (MediaCapabilities) ${yes(c.aacMultichannel)}`,
    `Local conversion: encode Opus ${yes(c.encodeOpus)}, AAC ${yes(c.encodeAac)}; decode ${Object.entries(c.decode)
      .map(([k, v]) => `${k} ${yes(v)}`)
      .join(', ')}; workers ${yes(c.workers)}`,
  ];
}

/* ------------------------------------------------------------------ local extraction runner */

export interface LocalProgress {
  processedSec: number;
  durationSec: number;
  bytesOut: number;
  /** Bytes of the input file covered so far (estimated from the processed time). */
  bytesIn: number;
  elapsedMs: number;
}

export interface LocalResult {
  bytes: number;
  parts: number;
  codec: string;
  mime: string;
  channels: number;
  sampleRate: number;
  /** Seconds to add to the video time to get the sidecar time. */
  offsetSec: number;
  trimStart: number;
  firstTs: number;
  videoFirstTs: number | null;
  durationSec: number;
  converted: boolean;
  elapsedMs: number;
  fileBytes: number;
  peakHeld: number;
}

export class LocalExtractError extends Error {
  constructor(
    message: string,
    readonly code: 'mapping' | 'unsupported' | 'failed' | 'source' | 'aborted',
  ) {
    super(message);
  }
}

export interface LocalJob {
  blob: Blob;
  trackNumber: number;
  expectCodec?: string;
  expectChannels?: number;
  mode: 'copy' | 'convert';
  signal: AbortSignal;
  /** Store one output part (resolve when it is on disk). */
  putPart: (index: number, blob: Blob) => Promise<void>;
  /** Overwrite bytes at `position` inside already stored parts. */
  patch: (position: number, data: Uint8Array) => Promise<void>;
  onProgress?: (p: LocalProgress) => void;
}

/** Run one extraction in a fresh worker (terminated at the end or on abort). */
export function runLocalExtraction(job: LocalJob): Promise<LocalResult> {
  return new Promise<LocalResult>((resolve, reject) => {
    if (job.signal.aborted) {
      reject(new LocalExtractError('Stopped', 'aborted'));
      return;
    }
    const t0 = performance.now();
    const worker = new Worker(new URL('./audioExtract.worker.ts', import.meta.url), { type: 'module', name: 'jellyglass-audio-extract' });
    let bytesOut = 0;
    let settled = false;
    const patches: Promise<void>[] = [];
    let writes = Promise.resolve();
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      job.signal.removeEventListener('abort', onAbort);
      worker.terminate();
      fn();
    };
    const onAbort = () => finish(() => reject(new LocalExtractError('Stopped', 'aborted')));
    job.signal.addEventListener('abort', onAbort);
    worker.onerror = (e) => finish(() => reject(new LocalExtractError(`Worker failed: ${e.message || 'could not start'}`, 'failed')));
    worker.onmessage = (e: MessageEvent) => {
      const m = e.data as import('./audioExtract.worker').ExtractMsg;
      if (settled) return;
      switch (m.type) {
        case 'info':
          break;
        case 'part':
          // Writes are serialised; the ack releases the worker's next part (backpressure).
          writes = writes.then(async () => {
            await job.putPart(m.index, m.blob);
            bytesOut += m.blob.size;
            worker.postMessage({ type: 'ack', index: m.index });
          });
          writes.catch((err) => finish(() => reject(new LocalExtractError(`Could not store the track: ${err instanceof Error ? err.message : String(err)}`, 'failed'))));
          break;
        case 'patch':
          patches.push(
            (writes = writes.then(() => job.patch(m.position, m.data))),
          );
          break;
        case 'progress':
          job.onProgress?.({
            processedSec: m.processedSec,
            durationSec: m.durationSec,
            bytesOut,
            bytesIn: m.durationSec > 0 ? Math.min(job.blob.size, (job.blob.size * m.processedSec) / m.durationSec) : 0,
            elapsedMs: performance.now() - t0,
          });
          break;
        case 'error':
          finish(() => reject(new LocalExtractError(m.message, m.code ?? 'failed')));
          break;
        case 'done': {
          const done = m;
          void writes
            .then(() => Promise.all(patches))
            .then(() =>
              finish(() =>
                resolve({
                  bytes: done.bytes,
                  parts: done.parts,
                  codec: done.outCodec,
                  mime: done.mime,
                  channels: done.channels,
                  sampleRate: done.sampleRate,
                  // The output starts at input time `trimStart`; Chrome's <video> clock is the file's own timestamps.
                  offsetSec: -done.trimStart,
                  trimStart: done.trimStart,
                  firstTs: done.firstTs,
                  videoFirstTs: done.videoFirstTs,
                  durationSec: done.durationSec,
                  converted: done.converted,
                  elapsedMs: performance.now() - t0,
                  fileBytes: job.blob.size,
                  peakHeld: done.peakHeld,
                }),
              ),
            )
            .catch((err) => finish(() => reject(new LocalExtractError(`Could not store the track: ${err instanceof Error ? err.message : String(err)}`, 'failed'))));
          break;
        }
      }
    };
    worker.postMessage({ type: 'start', blob: job.blob, trackNumber: job.trackNumber, expectCodec: job.expectCodec, expectChannels: job.expectChannels, mode: job.mode, convertCodec: 'opus', convertBitrate: CONVERT_BPS });
  });
}

/**
 * Play test of a stored audio file: play it muted for a moment and require that the clock moves and audio bytes get
 * decoded (Chrome's webkitAudioDecodedByteCount). Catches codecs / channel layouts that load metadata but do not decode.
 */
export function playTest(blob: Blob, atSec = 0, ms = 6000): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    a.muted = true;
    a.preload = 'auto';
    const url = URL.createObjectURL(blob);
    let done = false;
    const end = (ok: boolean, detail: string) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      clearInterval(poll);
      try {
        a.pause();
        a.removeAttribute('src');
        a.load();
      } catch {
        /* ignore */
      }
      URL.revokeObjectURL(url);
      resolve({ ok, detail });
    };
    const t = setTimeout(() => end(false, `did not play within ${ms / 1000} s (readyState ${a.readyState})`), ms);
    const start = () => {
      if (atSec > 0 && Number.isFinite(a.duration)) a.currentTime = Math.min(atSec, Math.max(0, a.duration - 2));
      void a.play().catch((err: unknown) => end(false, `play() refused: ${err instanceof DOMException ? err.name : String(err)}`));
    };
    let t0 = -1;
    const poll = setInterval(() => {
      const dec = (a as HTMLAudioElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount;
      if (t0 < 0 && !a.paused) t0 = a.currentTime;
      if (t0 >= 0 && a.currentTime - t0 > 0.25 && (dec === undefined || dec > 0)) end(true, `plays (${a.duration.toFixed(1)} s)`);
    }, 100);
    a.onloadedmetadata = start;
    a.onerror = () => end(false, a.error ? `MediaError ${a.error.code}${a.error.message ? `: ${a.error.message}` : ''}` : 'error');
    a.src = url;
  });
}
